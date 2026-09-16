import { Injectable } from "@nestjs/common";
import { InjectModel } from "@nestjs/sequelize";
import { QueryTypes } from "sequelize";
import { AssetUsageEvent, ToolOutcome, User } from "../models";
import { generateId } from "../common/crypto";

// First-party skill / plugin(MCP) / subagent usage analytics. The CAGIS PostToolUse hook emits one
// event per invocation (any plan, no Enterprise Analytics connector); this records them and rolls them
// up per-user and org-wide, and joins them to the `assets` inventory so "installed but never used" and
// "used but not inventoried" both fall out. Names are metadata only — never tool args/content.
const KINDS = new Set(["skill", "mcp", "subagent"]);
// Usage kind → the `assets.type` it corresponds to, so the inventory join lines up.
const KIND_TO_ASSET_TYPE: Record<string, string> = { skill: "skill", mcp: "mcp_server", subagent: "agent" };
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Injectable()
export class AssetUsageService {
  constructor(
    @InjectModel(AssetUsageEvent) private readonly events: typeof AssetUsageEvent,
    @InjectModel(ToolOutcome) private readonly outcomes: typeof ToolOutcome,
    @InjectModel(User) private readonly users: typeof User,
  ) {}

  // One FAILED tool call → one row. Best-effort (fire-and-forget from the PostToolUse hook); never throws.
  // Metadata only — the tool name + coarse outcome, never the error text.
  async recordOutcome(orgId: string, userId: string | null, d: { toolName?: string; outcome?: string; source?: string; sessionId?: string; cwd?: string }) {
    const tool = String(d?.toolName || "").trim().slice(0, 200);
    const outcome = String(d?.outcome || "").toLowerCase();
    if (!orgId || !tool || outcome !== "error") return { ok: false };
    try {
      await this.outcomes.create({
        id: generateId(), orgId, userId: userId || null, toolName: tool, outcome: "error",
        source: String(d.source || "claude-code").slice(0, 40),
        sessionId: d.sessionId ? String(d.sessionId).slice(0, 200) : null,
        cwd: d.cwd ? String(d.cwd).slice(0, 500) : null, ts: new Date(),
      } as any);
      return { ok: true };
    } catch { return { ok: false }; }
  }

  // One invocation → one row. Best-effort (fire-and-forget from the ingest controller); never throws.
  async record(orgId: string, userId: string | null, userEmail: string | null, d: { kind?: string; name?: string; toolName?: string; source?: string; sessionId?: string; cwd?: string }) {
    const kind = String(d?.kind || "").toLowerCase();
    const name = String(d?.name || "").trim().slice(0, 200);
    if (!orgId || !KINDS.has(kind) || !name) return { ok: false };
    try {
      await this.events.create({
        id: generateId(), orgId, userId: userId || null, userEmail: userEmail || null, kind, name,
        toolName: d.toolName ? String(d.toolName).slice(0, 200) : null,
        source: String(d.source || "claude-code").slice(0, 40),
        sessionId: d.sessionId ? String(d.sessionId).slice(0, 200) : null,
        cwd: d.cwd ? String(d.cwd).slice(0, 500) : null, ts: new Date(),
      } as any);
      return { ok: true };
    } catch { return { ok: false }; }
  }

  // Usage posture over a window: per-asset + per-user rollups + the inventory gap analysis. An optional
  // `userId` scopes the usage rollups (totals + byAsset + byUser) to one employee — the gaps stay org-wide
  // (they're inventory hygiene, orthogonal to who ran what).
  async usage(orgId: string, daysIn: number, userId?: string | null) {
    const days = Math.min(365, Math.max(1, Number(daysIn) || 30));
    const since = new Date(Date.now() - days * 86400000);
    // Validate the optional user scope is a UUID before trusting it in the comparison — an invalid value
    // is ignored (falls back to org-wide), never interpolated or allowed to 500 the uuid compare.
    const uid = userId && UUID_RE.test(String(userId)) ? String(userId) : null;
    const userAnd = uid ? "AND user_id=:uid" : ""; // scopes the usage rollups when a user is selected
    const seq = this.events.sequelize!;
    const q = (sql: string) => seq.query(sql, { replacements: { org: orgId, since, uid }, type: QueryTypes.SELECT }) as Promise<any[]>;

    const [totals, byAsset, byUser, installedNotUsed, usedNotInstalled] = await Promise.all([
      q(`SELECT count(*)::int events,
             count(DISTINCT name) FILTER (WHERE kind='skill')::int skills,
             count(DISTINCT name) FILTER (WHERE kind='mcp')::int mcp,
             count(DISTINCT name) FILTER (WHERE kind='subagent')::int subagents,
             count(DISTINCT user_id)::int active_users
         FROM asset_usage_events WHERE org_id=:org AND ts>=:since ${userAnd}`),
      q(`SELECT kind, name, count(*)::int invocations, count(DISTINCT user_id)::int users, max(ts) last_used
         FROM asset_usage_events WHERE org_id=:org AND ts>=:since ${userAnd}
         GROUP BY kind, name ORDER BY invocations DESC, users DESC LIMIT 100`),
      // Per-user rollup. topAssets = the 5 most-USED names (by invocation count, not alphabetical), so
      // the "Top used" column means what it says; distinct_assets is name-based to match topAssets.
      q(`WITH pu AS (
             SELECT user_id, name, count(*)::int c FROM asset_usage_events
             WHERE org_id=:org AND ts>=:since AND user_id IS NOT NULL ${userAnd} GROUP BY user_id, name)
         SELECT user_id, sum(c)::int invocations, count(*)::int distinct_assets,
             (array_agg(name ORDER BY c DESC, name))[1:5] top_names
         FROM pu GROUP BY user_id ORDER BY invocations DESC LIMIT 100`),
      // Inventory gap: assets present in the inventory of a governed type but with NO usage in the window.
      // GROUP BY (type,name) collapses the same asset installed on N machines (assets are per-device) to a
      // single reclaim candidate — otherwise the count + name list double-count across devices.
      q(`SELECT a.type, a.name, min(a.owner_email) owner_email, count(DISTINCT a.device_id)::int devices
         FROM assets a
         WHERE a.org_id=:org AND a.type IN ('skill','mcp_server','agent') AND a.removed_at IS NULL
           AND NOT EXISTS (
             SELECT 1 FROM asset_usage_events u
             WHERE u.org_id=a.org_id AND u.ts>=:since AND lower(u.name)=lower(a.name)
               AND u.kind = CASE a.type WHEN 'mcp_server' THEN 'mcp' WHEN 'agent' THEN 'subagent' ELSE 'skill' END)
         GROUP BY a.type, a.name ORDER BY a.type, a.name LIMIT 100`),
      // Reverse gap: used but never inventoried (a skill/plugin running off-inventory).
      q(`SELECT u.kind, u.name, count(*)::int invocations
         FROM asset_usage_events u
         WHERE u.org_id=:org AND u.ts>=:since
           AND NOT EXISTS (
             SELECT 1 FROM assets a
             WHERE a.org_id=u.org_id AND lower(a.name)=lower(u.name)
               AND a.type = CASE u.kind WHEN 'mcp' THEN 'mcp_server' WHEN 'subagent' THEN 'agent' ELSE 'skill' END)
         GROUP BY u.kind, u.name ORDER BY invocations DESC LIMIT 50`),
    ]);

    // Resolve user_id → display name (org-scoped by construction: ids come only from this org's rows).
    const uids = [...new Set((byUser as any[]).map((r) => r.user_id).filter(Boolean))];
    const uRows = uids.length ? await this.users.findAll({ where: { id: uids as any }, attributes: ["id", "username", "email"] }) : [];
    const nameOf = new Map(uRows.map((u) => [String(u.id), u.username || u.email || "unknown"]));

    const t = (totals as any[])[0] || {};
    return {
      window: { days, userId: uid },
      totals: { events: t.events || 0, skills: t.skills || 0, mcp: t.mcp || 0, subagents: t.subagents || 0, activeUsers: t.active_users || 0 },
      byAsset: (byAsset as any[]).map((r) => ({ kind: r.kind, name: r.name, invocations: r.invocations, users: r.users, lastUsed: r.last_used })),
      byUser: (byUser as any[]).map((r) => ({ userId: r.user_id, user: nameOf.get(String(r.user_id)) || "unknown", invocations: r.invocations, distinctAssets: r.distinct_assets, topAssets: r.top_names || [] })),
      gaps: {
        installedNotUsed: (installedNotUsed as any[]).map((r) => ({ type: r.type, name: r.name, owner: r.owner_email || null, devices: r.devices || 1 })),
        usedNotInstalled: (usedNotInstalled as any[]).map((r) => ({ kind: r.kind, name: r.name, invocations: r.invocations })),
      },
    };
  }

  // Team-lead usage analytics over a window, scoped to a set of member EMAILS (the caller resolves the
  // team → members and enforces authz). Returns the team-wide daily trend + a day-of-week × hour activity
  // heatmap, plus a PER-MEMBER breakdown that includes members with ZERO usage (LEFT-joined against the
  // roster) so the dashboard can flag low/idle users. Metadata only; org-scoped by construction (emails are
  // the caller's own team). Emails compared lower-cased (stored case isn't normalized).
  async teamUsage(orgId: string, daysIn: number, emails: string[]) {
    const days = Math.min(365, Math.max(1, Number(daysIn) || 30));
    const since = new Date(Date.now() - days * 86400000);
    const mails = [...new Set((emails || []).map((e) => String(e || "").trim().toLowerCase()).filter(Boolean))];
    const empty = { window: { days, members: 0 }, totals: { events: 0, activeUsers: 0, members: 0 }, daily: [] as any[], heatmap: [] as any[], byKind: { skill: 0, mcp: 0, subagent: 0 }, byAsset: [] as any[], members: [] as any[] };
    if (!mails.length) return empty;
    const seq = this.events.sequelize!;
    const q = (sql: string) => seq.query(sql, { replacements: { org: orgId, since, mails }, type: QueryTypes.SELECT }) as Promise<any[]>;
    // Constant predicate (no user input interpolated — org/since/mails are all bound replacements).
    const W = "WHERE org_id=:org AND ts>=:since AND lower(user_email) IN (:mails)";
    const [totals, daily, heat, kinds, byAsset, perUser, perUserDaily] = await Promise.all([
      q(`SELECT count(*)::int events, count(DISTINCT lower(user_email))::int active_users FROM asset_usage_events ${W}`),
      q(`SELECT to_char(date_trunc('day', ts),'YYYY-MM-DD') AS ymd, count(*)::int c FROM asset_usage_events ${W} GROUP BY 1 ORDER BY 1`),
      q(`SELECT EXTRACT(dow FROM ts)::int AS dow, EXTRACT(hour FROM ts)::int AS hr, count(*)::int c FROM asset_usage_events ${W} GROUP BY 1,2`),
      q(`SELECT kind, count(*)::int c FROM asset_usage_events ${W} GROUP BY kind`),
      q(`SELECT kind, name, count(*)::int invocations, count(DISTINCT lower(user_email))::int users FROM asset_usage_events ${W} GROUP BY kind,name ORDER BY invocations DESC, users DESC LIMIT 20`),
      q(`SELECT lower(user_email) email, count(*)::int invocations, count(DISTINCT date_trunc('day',ts))::int active_days, max(ts) last_used FROM asset_usage_events ${W} GROUP BY 1`),
      q(`SELECT lower(user_email) email, to_char(date_trunc('day',ts),'YYYY-MM-DD') AS ymd, count(*)::int c FROM asset_usage_events ${W} GROUP BY 1,2 ORDER BY 2`),
    ]);
    // Resolve email → display name for the whole org (small count; one query).
    const uRows = await this.users.findAll({ where: { orgId }, attributes: ["username", "email"] });
    const nameOf = new Map(uRows.filter((u) => u.email).map((u) => [String(u.email).toLowerCase(), u.username || u.email]));
    const dailyByEmail = new Map<string, { date: string; value: number }[]>();
    for (const r of perUserDaily as any[]) { const a = dailyByEmail.get(r.email) || []; a.push({ date: r.ymd, value: r.c }); dailyByEmail.set(r.email, a); }
    const usageByEmail = new Map((perUser as any[]).map((r) => [r.email, r]));
    // Every member (0 for unused) → per-user trend + low-user flagging on the client. Busiest first.
    const members = mails
      .map((email) => { const u: any = usageByEmail.get(email) || {}; return { email, user: nameOf.get(email) || email, invocations: u.invocations || 0, activeDays: u.active_days || 0, lastUsed: u.last_used || null, daily: dailyByEmail.get(email) || [] }; })
      .sort((a, b) => b.invocations - a.invocations);
    const t: any = (totals as any[])[0] || {};
    const byKind: any = { skill: 0, mcp: 0, subagent: 0 };
    for (const r of kinds as any[]) byKind[r.kind] = r.c;
    return {
      window: { days, members: mails.length },
      totals: { events: t.events || 0, activeUsers: t.active_users || 0, members: mails.length },
      daily: (daily as any[]).map((r) => ({ date: r.ymd, value: r.c })),
      heatmap: (heat as any[]).map((r) => ({ dow: r.dow, hour: r.hr, value: r.c })),
      byKind,
      byAsset: (byAsset as any[]).map((r) => ({ kind: r.kind, name: r.name, invocations: r.invocations, users: r.users })),
      members,
    };
  }

  // Drill-down detail behind the usage rollups — the rows a dashboard cell expands to. Two modes,
  // org-scoped and fail-safe (best-effort analytics — never throws into the request path):
  //   • asset mode (a `name`, optional `kind`): WHICH users ran that asset, ranked by invocations —
  //     what the per-asset "Users"/"Runs" count expands to. An optional `userId` narrows it to one
  //     employee (so it lines up with the page's scoped byAsset table).
  //   • user mode (a `userId`, no name): WHAT that user runs, per asset — what a By-user row expands to.
  // Every value is bound (validated at the boundary): `name` is length-capped and matched
  // case-insensitively (same as the rollup/gap joins), `kind` is allow-listed, and any userId is
  // UUID-validated before it reaches the uuid compare. No selector → an empty result, never an error.
  async usageDetail(orgId: string, daysIn: number, sel: { name?: string | null; kind?: string | null; userId?: string | null }) {
    const days = Math.min(365, Math.max(1, Number(daysIn) || 30));
    const since = new Date(Date.now() - days * 86400000);
    const name = sel?.name ? String(sel.name).trim().slice(0, 200) : "";
    const kind = sel?.kind && KINDS.has(String(sel.kind).toLowerCase()) ? String(sel.kind).toLowerCase() : null;
    const uid = sel?.userId && UUID_RE.test(String(sel.userId)) ? String(sel.userId) : null;
    const seq = this.events.sequelize!;
    const q = (sql: string, extra: Record<string, any> = {}) =>
      seq.query(sql, { replacements: { org: orgId, since, name, kind, uid, ...extra }, type: QueryTypes.SELECT }) as Promise<any[]>;
    const empty = (mode: string) => ({ mode, rows: [] as any[], total: 0 });

    // Asset mode: a name identifies the asset. Who ran it, ranked by count.
    if (name) {
      const rows = await q(
        `SELECT user_id, count(*)::int invocations, max(ts) last_used
           FROM asset_usage_events
          WHERE org_id=:org AND ts>=:since AND lower(name)=lower(:name) AND user_id IS NOT NULL
            ${kind ? "AND kind=:kind" : ""} ${uid ? "AND user_id=:uid" : ""}
          GROUP BY user_id ORDER BY invocations DESC, user_id LIMIT 200`,
      );
      const uids = [...new Set(rows.map((r) => r.user_id).filter(Boolean))];
      const uRows = uids.length ? await this.users.findAll({ where: { id: uids as any }, attributes: ["id", "username", "email"] }) : [];
      const nameOf = new Map(uRows.map((u) => [String(u.id), u.username || u.email || "unknown"]));
      const out = rows.map((r) => ({ userId: r.user_id, user: nameOf.get(String(r.user_id)) || "unknown", invocations: r.invocations, lastUsed: r.last_used }));
      return { mode: "asset", rows: out, total: out.length };
    }

    // User mode: a userId identifies the employee. What they run, per asset, ranked by count.
    if (uid) {
      const rows = await q(
        `SELECT kind, name, count(*)::int invocations, max(ts) last_used
           FROM asset_usage_events
          WHERE org_id=:org AND ts>=:since AND user_id=:uid
          GROUP BY kind, name ORDER BY invocations DESC, name LIMIT 200`,
      );
      const out = rows.map((r) => ({ kind: r.kind, name: r.name, invocations: r.invocations, lastUsed: r.last_used }));
      return { mode: "user", rows: out, total: out.length };
    }

    return empty("none"); // no selector → nothing to expand
  }
}
