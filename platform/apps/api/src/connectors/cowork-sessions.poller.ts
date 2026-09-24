// Anthropic Compliance API — Cowork (and Claude Code) SESSION TRANSCRIPT poller. Unlike compliance.poller
// (metadata Activity Feed, never content), these endpoints return CONTENT: user prompts, assistant
// responses, and tool calls/results. Enterprise-only; same Compliance Access Key (read:compliance_user_data).
//
// Two families:
//   • remote — GET /v1/compliance/apps/sessions/remote   (product_surface=cowork_remote; Cowork on
//     claude.ai web/mobile). Supports a SERVER-SIDE user_ids[] allow-list → excluded users are NEVER
//     fetched. We refuse to call it without ids (fail-closed; an empty filter would return everyone).
//   • local  — GET /v1/compliance/apps/sessions/local    (product_surface=cowork; Cowork in Claude
//     Desktop). NO user filter → the caller must drop excluded users BEFORE storing (localSessionAllowed).
// Transcript: GET /v1/compliance/apps/sessions/{remote|local}/{id}/messages.
// Pagination is page/next_page (stop when next_page is null); list envelope is { sessions, next_page }.
//
// Spec: https://platform.claude.com/docs/en/manage-claude/compliance-sessions (verified 2026-09-21).
// Re-confirm param/response shapes at first real run; a silently-ignored user_ids[] filter MUST fail
// closed (the service keeps a belt-and-suspenders in-memory allow filter regardless).

const DEFAULT_BASE = "https://api.anthropic.com";
const ANTHROPIC_VERSION = "2023-06-01";
const MAX_PAGES = 50;
const MAX_TURN_BYTES = 1_000_000; // bound each stored transcript turn (mirror the forensic transcript path)

async function fetchJson(url: string, headers: Record<string, string>, label: string): Promise<any> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 20000);
  try {
    // redirect:"error" — a connector baseUrl that 302-redirects to an internal/metadata host is an SSRF; refuse to follow.
    const res = await fetch(url, { headers, signal: ctrl.signal, redirect: "error" });
    if (!res.ok) throw new Error(`${label}: HTTP ${res.status} ${(await res.text().catch(() => "")).slice(0, 160)}`);
    return await res.json();
  } finally {
    clearTimeout(t);
  }
}

export type CoworkSession = {
  sessionId: string;
  actorEmail: string | null;
  actorUserId: string | null;
  productSurface: string | null;
  createdAt: Date;
};

// Pull window. `updated_at.gte` polls sessions active since the last pass; per Anthropic's guidance we
// set the bound a few minutes BEFORE the last sync (never exactly at it) so a call still indexing at
// that moment isn't permanently dropped. Fresh sync backfills 30 days.
export function coworkWindow(lastSyncAt: Date | null): { sinceISO: string; end: Date } {
  const end = new Date();
  const since = lastSyncAt ? new Date(lastSyncAt.getTime() - 5 * 60000) : new Date(end.getTime() - 30 * 86400000);
  return { sinceISO: since.toISOString(), end };
}

// Pure: provider session → normalized shape. (No I/O — unit-testable.)
export function mapCoworkSession(s: any): CoworkSession {
  const u = s?.user || {};
  return {
    sessionId: String(s?.id || ""),
    actorEmail: u?.email_address ? String(u.email_address).toLowerCase() : null,
    actorUserId: u?.id ? String(u.id) : null,
    productSurface: s?.product_surface ? String(s.product_surface) : null,
    createdAt: s?.created_at ? new Date(s.created_at) : new Date(),
  };
}

// Pure: one transcript message → a single role-prefixed text turn, ready for DLP scan + redacted store.
// Handles BOTH message shapes: a bare-string `content` (the common shape for a simple prompt) AND a
// block array (text / tool_use / tool_result). Returns "" when there's no renderable content, so the
// caller's `if (!text) continue` guard is real (never stores/scans an empty role-only turn). Bounded.
export function renderTurnText(msg: any): string {
  const role = String(msg?.role || "?");
  const parts: string[] = [];
  const content = msg?.content;
  if (typeof content === "string") {
    if (content) parts.push(content);
  } else {
    for (const b of Array.isArray(content) ? content : []) {
      if (b?.type === "text" && b.text != null) parts.push(String(b.text));
      else if (b?.type === "tool_use") parts.push(`[tool_use ${String(b?.name || "")}] ${JSON.stringify(b?.input ?? {}).slice(0, 4000)}`);
      else if (b?.type === "tool_result") {
        const c = b?.content;
        const txt = Array.isArray(c) ? c.map((x: any) => (x?.text != null ? String(x.text) : "")).join("\n") : typeof c === "string" ? c : JSON.stringify(c ?? "").slice(0, 4000);
        parts.push(`[tool_result] ${txt}`);
      }
    }
  }
  if (!parts.length) return ""; // no renderable content → caller skips this turn
  return `${role}: ${parts.join("\n")}`.slice(0, MAX_TURN_BYTES);
}

// Per-user exclusion for REMOTE (cloud) sessions — belt-and-suspenders in-memory check on top of the
// server-side user_ids[] allow-list, in case the provider ever silently ignores the filter. An actor
// with no id, or one not in the enabled allow-list, is never stored (the CEO guarantee for the cloud path).
export function remoteSessionAllowed(actorUserId: string | null | undefined, allowIds: Set<string>): boolean {
  return !!actorUserId && allowIds.has(String(actorUserId));
}

// Per-user exclusion for LOCAL sessions (no server-side user filter): store ONLY an actor who is an
// enabled employee and not explicitly disabled. Fail-closed: an unattributable/unknown actor is dropped
// (never store a local transcript we can't tie to a hosted_visibility-enabled employee). This is the
// CEO-exclusion guarantee for the local path.
export function localSessionAllowed(actorEmail: string | null | undefined, enabled: Set<string>, disabled: Set<string>): boolean {
  const e = actorEmail ? String(actorEmail).toLowerCase() : "";
  if (!e) return false;
  if (disabled.has(e)) return false;
  return enabled.has(e);
}

// List sessions. REMOTE requires a non-empty user allow-list (fail-closed); LOCAL has no user filter.
export async function fetchCoworkSessions(
  apiKey: string,
  baseUrl: string | undefined,
  opts: { scope: "remote" | "local"; userIds?: string[]; sinceISO?: string },
): Promise<any[]> {
  if (opts.scope === "remote" && !opts.userIds?.length) {
    throw new Error("refusing to fetch remote Cowork sessions without a user allow-list (would return all users)");
  }
  const base = (baseUrl || DEFAULT_BASE).replace(/\/+$/, "");
  const headers = { "x-api-key": apiKey, "anthropic-version": ANTHROPIC_VERSION };
  const path = opts.scope === "remote" ? "/v1/compliance/apps/sessions/remote" : "/v1/compliance/apps/sessions/local";
  const out: any[] = [];
  let page: string | null = null;
  for (let i = 0; i < MAX_PAGES; i++) {
    const qs = new URLSearchParams({ limit: "200" });
    if (opts.sinceISO) qs.set("updated_at.gte", opts.sinceISO);
    if (opts.scope === "remote") for (const id of opts.userIds!) qs.append("user_ids[]", id);
    if (page) qs.set("page", page);
    const body = await fetchJson(`${base}${path}?${qs}`, headers, "Cowork sessions");
    for (const s of Array.isArray(body?.sessions) ? body.sessions : []) out.push(s);
    if (body?.next_page) page = String(body.next_page);
    else break;
  }
  return out;
}

// One session's transcript (paginated). Returns raw message objects ({ id, role, content[] }).
export async function fetchSessionMessages(apiKey: string, baseUrl: string | undefined, scope: "remote" | "local", sessionId: string): Promise<any[]> {
  const base = (baseUrl || DEFAULT_BASE).replace(/\/+$/, "");
  const headers = { "x-api-key": apiKey, "anthropic-version": ANTHROPIC_VERSION };
  const path = `/v1/compliance/apps/sessions/${scope}/${encodeURIComponent(sessionId)}/messages`;
  const out: any[] = [];
  let page: string | null = null;
  for (let i = 0; i < MAX_PAGES; i++) {
    const qs = new URLSearchParams({ limit: "200" });
    if (page) qs.set("page", page);
    const body = await fetchJson(`${base}${path}?${qs}`, headers, "Cowork session messages");
    for (const m of Array.isArray(body?.messages) ? body.messages : []) out.push(m);
    if (body?.next_page) page = String(body.next_page);
    else break;
  }
  return out;
}
