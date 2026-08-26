// Anthropic Compliance API poller. Pulls org admin/resource ACTIVITY events (never prompt/response
// content) and maps them to ComplianceEvent rows. Per-employee exclusion is enforced SERVER-SIDE via
// the actor_ids[] allow-list — disabled employees' events are never fetched.
//
// Spec verified against https://platform.claude.com/docs/en/api/compliance/activities (2026-06-19):
//   GET /v1/compliance/activities  ·  x-api-key  ·  actor_ids[] (alias user_ids[]) allow-list,
//   created_at[gte]/[lte] RFC3339, cursor pagination (after_id ← last_id, has_more), limit≤5000.
//   actor: { type:"user_actor", user_id, email_address, ... }.
// Re-confirm at first real run; a silently-ignored actor filter must fail closed (see service).

const DEFAULT_BASE = "https://api.anthropic.com";
const ANTHROPIC_VERSION = "2023-06-01";
const MAX_PAGES = 50;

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

// Pull window [start, end]; re-pull the last day to catch late-arriving events.
export function complianceWindow(lastSyncAt: Date | null): { start: Date; end: Date } {
  const end = new Date();
  const start = lastSyncAt ? new Date(lastSyncAt.getTime() - 86400000) : new Date(end.getTime() - 30 * 86400000);
  return { start, end };
}

// Resolve org members → { emailLower: user_id } via the Compliance Org Data directory. Needed to
// build the actor allow-list BEFORE fetching activities, so disabled employees are never fetched.
// Flow: list orgs under the parent → list each org's users. Requires a Compliance Access Key
// (sk-ant-api01-…) with read:compliance_org_data + read:compliance_user_data scopes (an Admin key
// returns 403). Directory pages with next_page/page (not the activity feed's after_id cursor).
export async function resolveOrgMembers(apiKey: string, baseUrl?: string): Promise<Record<string, string>> {
  const base = (baseUrl || DEFAULT_BASE).replace(/\/+$/, "");
  const headers = { "x-api-key": apiKey };
  const map: Record<string, string> = {};
  const orgsBody = await fetchJson(`${base}/v1/compliance/organizations`, headers, "Compliance organizations");
  for (const o of Array.isArray(orgsBody?.data) ? orgsBody.data : []) {
    const uuid = o?.uuid ? String(o.uuid) : "";
    if (!uuid) continue;
    let pageTok: string | null = null;
    for (let i = 0; i < MAX_PAGES; i++) {
      const qs = new URLSearchParams({ limit: "500" });
      if (pageTok) qs.set("page", pageTok);
      const body = await fetchJson(`${base}/v1/compliance/organizations/${uuid}/users?${qs}`, headers, "Compliance org users");
      for (const u of Array.isArray(body?.data) ? body.data : []) {
        const email = String(u?.email || "").toLowerCase();
        const id = u?.id ? String(u.id) : "";
        if (email && id) map[email] = id;
      }
      if (body?.has_more && body?.next_page) pageTok = String(body.next_page);
      else break;
    }
  }
  return map;
}

// --- Compliance Org Data (directory + effective settings) — live-read governance views ---

export async function listOrgs(apiKey: string, baseUrl?: string): Promise<{ uuid: string; name: string; createdAt: string }[]> {
  const base = (baseUrl || DEFAULT_BASE).replace(/\/+$/, "");
  const body = await fetchJson(`${base}/v1/compliance/organizations`, { "x-api-key": apiKey }, "Compliance organizations");
  return (Array.isArray(body?.data) ? body.data : []).map((o: any) => ({ uuid: String(o?.uuid || ""), name: String(o?.name || ""), createdAt: String(o?.created_at || "") })).filter((o) => o.uuid);
}

// Effective settings + roles + groups for one org. Each section is independently scope-gated
// (settings → read:compliance_org_settings, roles/groups → read:compliance_org_data), so each call
// is tolerant: a section the key can't read comes back empty with an error note rather than failing all.
export async function fetchOrgGovernance(apiKey: string, baseUrl: string | undefined, orgUuid: string) {
  const base = (baseUrl || DEFAULT_BASE).replace(/\/+$/, "");
  const headers = { "x-api-key": apiKey };
  const errors: Record<string, string> = {};
  const tryGet = async (path: string, label: string) => {
    try { return await fetchJson(`${base}${path}`, headers, label); } catch (e: any) { errors[label] = String(e?.message || e).slice(0, 120); return null; }
  };
  const settings = await tryGet(`/v1/compliance/organizations/${orgUuid}/settings`, "settings");
  const roles = await tryGet(`/v1/compliance/organizations/${orgUuid}/roles?limit=200`, "roles");
  const groups = await tryGet(`/v1/compliance/groups?limit=200`, "groups");
  return {
    settings: Array.isArray(settings?.settings) ? settings.settings : [],
    roles: Array.isArray(roles?.data) ? roles.data : [],
    groups: Array.isArray(groups?.data) ? groups.data : [],
    errors,
  };
}

export type ComplianceRow = {
  externalId: string; ts: Date; actorEmail: string | null; actorUserId: string | null;
  action: string; resourceType: string | null; raw: any;
};

// Coarse resource bucket from the activity type (the base event has no explicit resource field).
function resourceOf(type: string): string {
  const t = String(type || "").toLowerCase();
  if (/api_key/.test(t)) return "api_key";
  if (/user|member|invite|seat/.test(t)) return "member";
  if (/workspace|org/.test(t)) return "workspace";
  if (/file/.test(t)) return "file";
  if (/skill/.test(t)) return "skill";
  return "other";
}

// Pure: provider event → ComplianceRow. (No I/O — unit-testable.)
export function mapActivity(a: any): ComplianceRow {
  const actor = a?.actor || {};
  return {
    externalId: String(a?.id || ""),
    ts: a?.created_at ? new Date(a.created_at) : new Date(),
    actorEmail: actor?.email_address ? String(actor.email_address) : null,
    actorUserId: actor?.user_id ? String(actor.user_id) : null,
    action: String(a?.type || "unknown"),
    resourceType: resourceOf(a?.type),
    raw: a,
  };
}

// Fetch activities for ONLY the given actor ids (server-side allow-list). Caller must pass a
// non-empty actorIds — an empty list here would (per API semantics) return everyone, so the
// service refuses to call this without ids (fail-closed).
export async function fetchActivities(apiKey: string, baseUrl: string | undefined, opts: { actorIds: string[]; sinceISO?: string }): Promise<any[]> {
  if (!opts.actorIds?.length) throw new Error("refusing to fetch without an actor allow-list (would return all members)");
  const base = (baseUrl || DEFAULT_BASE).replace(/\/+$/, "");
  const headers = { "x-api-key": apiKey, "anthropic-version": ANTHROPIC_VERSION };
  const out: any[] = [];
  let after: string | null = null;
  for (let i = 0; i < MAX_PAGES; i++) {
    const qs = new URLSearchParams({ limit: "1000", order: "asc" });
    if (opts.sinceISO) qs.set("created_at[gte]", opts.sinceISO);
    for (const id of opts.actorIds) qs.append("actor_ids[]", id);
    if (after) qs.set("after_id", after);
    const body = await fetchJson(`${base}/v1/compliance/activities?${qs}`, headers, "Anthropic compliance activities");
    for (const a of Array.isArray(body?.data) ? body.data : []) out.push(a);
    if (body?.has_more && body?.last_id) after = String(body.last_id);
    else break;
  }
  return out;
}
