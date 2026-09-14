import { Injectable } from "@nestjs/common";
import { InjectModel } from "@nestjs/sequelize";
import { QueryTypes } from "sequelize";
import { AssetUsageEvent, User } from "../models";

// The interaction advisor ("Coach"). Turns the first-party telemetry CAGIS already collects into
// personal, self-scoped, metadata-only suggestions for working better with an AI agent — never prompt
// content, never a manager surveillance surface. Best-effort like the rest of the analytics tier: it
// wraps every query and returns an empty list rather than throwing into the request path.
//
// Phase 1 signals (this file): two capability nudges computed purely from asset_usage_events + the
// inventory —
//   • team_skill     — a skill/plugin/subagent adopted by the user's teammates (or, with no team, by
//                      enough of the org) that the user hasn't run. Falls back org-wide.
//   • unused_install — something installed under the user's own email that they've never run in the
//                      window (learn-it or reclaim-it).
// Later phases add efficiency signals (metadata-only) and the recurring-task → skill loop.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KIND_LABEL: Record<string, string> = { skill: "skill", mcp: "plugin", subagent: "subagent" };
const TYPE_TO_KIND: Record<string, string> = { skill: "skill", mcp_server: "mcp", agent: "subagent" };

export type Recommendation = {
  id: string;
  kind: "team_skill" | "unused_install" | "used_not_inventoried" | "repeated_denial" | "repeated_failure" | "costly_vs_peers";
  priority: number;
  title: string;
  detail: string;
  asset: { kind: string; name: string };
  evidence: Record<string, any>;
};

@Injectable()
export class RecommendationsService {
  constructor(
    @InjectModel(AssetUsageEvent) private readonly events: typeof AssetUsageEvent,
    @InjectModel(User) private readonly users: typeof User,
  ) {}

  async forUser(orgId: string, userId: string, daysIn = 30): Promise<{ window: { days: number }; generatedAt: string; recommendations: Recommendation[] }> {
    const days = Math.min(365, Math.max(1, Number(daysIn) || 30));
    const empty = { window: { days }, generatedAt: new Date().toISOString(), recommendations: [] as Recommendation[] };
    // Validate the identity at the boundary — an invalid/unknown user resolves to no recommendations,
    // never a 500 (the uuid compare would otherwise throw on a non-uuid).
    if (!orgId || !UUID_RE.test(String(userId))) return empty;
    let me: any;
    try {
      me = await this.users.findOne({ where: { id: userId, orgId } as any, attributes: ["id", "email", "teamId"] });
    } catch { return empty; }
    if (!me) return empty;

    const seq = this.events.sequelize!;
    const hasTeam = !!me.teamId;
    const q = (sql: string, extra: Record<string, any> = {}) =>
      seq.query(sql, { replacements: { org: orgId, uid: userId, since: new Date(Date.now() - days * 86400000), email: me.email || "", ...extra }, type: QueryTypes.SELECT }) as Promise<any[]>;

    const recs: Recommendation[] = [];
    try {
      // team_skill — adopted by peers (same team, else the whole org) but not by me. A team peer set of
      // one is weak signal, so require >=2 adopters on a team and >=3 org-wide for the fallback.
      const peerFilter = hasTeam ? "team_id = :team" : "TRUE";
      const teamRows = await q(
        `WITH mine AS (
             SELECT DISTINCT kind, lower(name) AS name FROM asset_usage_events
             WHERE org_id = :org AND user_id = :uid AND ts >= :since),
           peers AS (SELECT id FROM users WHERE org_id = :org AND id <> :uid AND ${peerFilter})
         SELECT e.kind, e.name, count(DISTINCT e.user_id)::int AS adopters, count(*)::int AS runs
           FROM asset_usage_events e
          WHERE e.org_id = :org AND e.ts >= :since AND e.user_id IN (SELECT id FROM peers)
          GROUP BY e.kind, e.name
         HAVING count(DISTINCT e.user_id) >= :minAdopters
            AND NOT EXISTS (SELECT 1 FROM mine m WHERE m.kind = e.kind AND m.name = lower(e.name))
          ORDER BY adopters DESC, runs DESC, e.name LIMIT 5`,
        { team: me.teamId || null, minAdopters: hasTeam ? 2 : 3 },
      );
      for (const r of teamRows) {
        const label = KIND_LABEL[r.kind] || r.kind;
        recs.push({
          id: `team_skill:${r.kind}:${String(r.name).toLowerCase()}`,
          kind: "team_skill",
          priority: 80 + Math.min(19, r.adopters), // team/org adoption is the strongest phase-1 signal
          title: `Try “${r.name}”`,
          detail: hasTeam
            ? `${r.adopters} of your teammates use this ${label} — you haven't yet. Adopting what your team already relies on is the fastest win.`
            : `${r.adopters} people in your org use this ${label} — you haven't yet.`,
          asset: { kind: r.kind, name: r.name },
          evidence: { adopters: r.adopters, runs: r.runs, scope: hasTeam ? "team" : "org" },
        });
      }
    } catch { /* best-effort: skip this signal */ }

    try {
      // unused_install — installed under my email, governed type, never run by me in the window.
      const unusedRows = await q(
        `SELECT a.type, a.name, count(DISTINCT a.device_id)::int AS devices
           FROM assets a
          WHERE a.org_id = :org AND a.removed_at IS NULL AND a.owner_email IS NOT NULL
            AND lower(a.owner_email) = lower(:email)
            AND a.type IN ('skill','mcp_server','agent')
            AND NOT EXISTS (
              SELECT 1 FROM asset_usage_events u
               WHERE u.org_id = a.org_id AND u.user_id = :uid AND u.ts >= :since
                 AND lower(u.name) = lower(a.name)
                 AND u.kind = CASE a.type WHEN 'mcp_server' THEN 'mcp' WHEN 'agent' THEN 'subagent' ELSE 'skill' END)
          GROUP BY a.type, a.name ORDER BY a.type, a.name LIMIT 5`,
      );
      for (const r of unusedRows) {
        recs.push({
          id: `unused_install:${r.type}:${String(r.name).toLowerCase()}`,
          kind: "unused_install",
          priority: 40,
          title: `You installed “${r.name}” but haven't used it`,
          detail: `Installed on ${r.devices} of your machine${r.devices === 1 ? "" : "s"} with no runs in the last ${days} days. Give it a try — or remove it to shrink your agent's surface area.`,
          asset: { kind: TYPE_TO_KIND[r.type] || r.type, name: r.name },
          evidence: { devices: r.devices },
        });
      }
    } catch { /* best-effort */ }

    try {
      // used_not_inventoried — the reverse gap: a skill/plugin/subagent the user RUNS that has no matching
      // entry in the governed inventory (running off-inventory). A hygiene nudge — install it the standard
      // way so it's covered by policy. Metadata only; mirrors the org-level gap, scoped to what THIS user runs.
      const offRows = await q(
        `SELECT u.kind, u.name, count(*)::int AS invocations
           FROM asset_usage_events u
          WHERE u.org_id = :org AND u.user_id = :uid AND u.ts >= :since
            AND NOT EXISTS (
              SELECT 1 FROM assets a
               WHERE a.org_id = u.org_id AND a.removed_at IS NULL AND lower(a.name) = lower(u.name)
                 AND a.type = CASE u.kind WHEN 'mcp' THEN 'mcp_server' WHEN 'subagent' THEN 'agent' ELSE 'skill' END)
          GROUP BY u.kind, u.name ORDER BY invocations DESC, u.name LIMIT 5`,
      );
      for (const r of offRows) {
        const label = KIND_LABEL[r.kind] || r.kind;
        recs.push({
          id: `used_not_inventoried:${r.kind}:${String(r.name).toLowerCase()}`,
          kind: "used_not_inventoried",
          priority: 45,
          title: `“${r.name}” isn't in your inventory`,
          detail: `You've run this ${label} ${r.invocations} time${r.invocations === 1 ? "" : "s"}, but it isn't tracked in your governed inventory — it may be running off-inventory. Installing it the standard way keeps it covered by policy and visible to your team.`,
          asset: { kind: r.kind, name: r.name },
          evidence: { invocations: r.invocations },
        });
      }
    } catch { /* best-effort */ }

    try {
      // repeated_denial — a friction signal: a tool the gate blocked >=3 times for this user. Metadata
      // only (tool name + counts); the redacted `subject`/`reason` are never surfaced. Being repeatedly
      // walled off is annoying and actionable — either the policy needs a tweak or there's a better path.
      const denialRows = await q(
        `SELECT tool_name, count(*)::int AS denials, count(DISTINCT session_id)::int AS sessions, max(created_at) AS last_denied_at
           FROM approvals
          WHERE org_id = :org AND user_id = :uid AND status = 'deny' AND created_at >= :since AND tool_name IS NOT NULL
          GROUP BY tool_name HAVING count(*) >= :k
          ORDER BY denials DESC, last_denied_at DESC LIMIT 5`,
        { k: 3 },
      );
      for (const r of denialRows) {
        recs.push({
          id: `repeated_denial:${String(r.tool_name).toLowerCase()}`,
          kind: "repeated_denial",
          priority: 70, // friction ranks below team adoption but above reclaim/cost nudges
          title: `Repeatedly blocked on ${r.tool_name}`,
          detail: `Your agent was blocked ${r.denials} time${r.denials === 1 ? "" : "s"} on ${r.tool_name} in the last ${days} days. If this is legitimate work, ask an admin to adjust the policy — or switch to a governed alternative so you stop hitting the wall.`,
          asset: { kind: "tool", name: r.tool_name },
          evidence: { denials: r.denials, sessions: r.sessions },
        });
      }
    } catch { /* best-effort */ }

    try {
      // repeated_failure — a "suggest a better path" signal: a tool whose calls errored >=3 times for this
      // user (from the PostToolUse failure beacon). Metadata only (tool name + counts, never error text). A
      // recurring failure usually means a better tool, a skill, or a more specific approach exists.
      const failRows = await q(
        `SELECT tool_name, count(*)::int AS failures, count(DISTINCT session_id)::int AS sessions, max(ts) AS last_failed_at
           FROM tool_outcomes
          WHERE org_id = :org AND user_id = :uid AND outcome = 'error' AND ts >= :since AND tool_name IS NOT NULL
          GROUP BY tool_name HAVING count(*) >= :k
          ORDER BY failures DESC, last_failed_at DESC LIMIT 5`,
        { k: 3 },
      );
      for (const r of failRows) {
        recs.push({
          id: `repeated_failure:${String(r.tool_name).toLowerCase()}`,
          kind: "repeated_failure",
          priority: 68, // sits with the other friction signals
          title: `Repeated errors on ${r.tool_name}`,
          detail: `Your ${r.tool_name} calls errored ${r.failures} time${r.failures === 1 ? "" : "s"} in the last ${days} days. A recurring failure usually means a better tool, a saved skill, or a more specific approach would get you there faster — worth a look.`,
          asset: { kind: "tool", name: r.tool_name },
          evidence: { failures: r.failures, sessions: r.sessions },
        });
      }
    } catch { /* best-effort */ }

    try {
      // costly_vs_peers — an AI-FinOps nudge: this user's authoritative (gateway/admin-API) spend is well
      // above their team's median. K-anonymized (>=3 peers with cost) so it never singles out a tiny team,
      // and framed as a helpful lever (routing / reuse), not a scorecard. Absent gateway cost → no signal.
      const costRows = await q(
        `WITH me AS (SELECT team_id FROM users WHERE id = :uid AND org_id = :org),
           per_user AS (
             SELECT e.user_id, SUM(e.cost_usd)::numeric AS cost
               FROM usage_events e JOIN users u ON u.id = e.user_id AND u.org_id = :org
              WHERE e.org_id = :org AND e.ts >= :since AND e.source IN ('gateway','admin_api')
                AND (SELECT team_id FROM me) IS NOT NULL AND u.team_id = (SELECT team_id FROM me)
              GROUP BY e.user_id)
         SELECT (SELECT cost FROM per_user WHERE user_id = :uid) AS my_cost,
                percentile_cont(0.5) WITHIN GROUP (ORDER BY cost) AS team_median,
                count(*)::int AS peer_n
           FROM per_user`,
      );
      const c = costRows[0];
      const myCost = c && c.my_cost != null ? Number(c.my_cost) : null;
      const median = c && c.team_median != null ? Number(c.team_median) : 0;
      if (c && c.peer_n >= 3 && myCost != null && median > 0 && myCost >= median * 2) {
        const mult = Math.round((myCost / median) * 10) / 10;
        recs.push({
          id: "costly_vs_peers",
          kind: "costly_vs_peers",
          priority: 55,
          title: "You're spending well above your team's typical",
          detail: `Your agent spend is about ${mult}× your team's median over the last ${days} days. Routing routine work to a cheaper model, or reusing a skill instead of re-prompting from scratch, can cut this quickly.`,
          asset: { kind: "cost", name: "agent spend" },
          evidence: { multiple: mult, peers: c.peer_n },
        });
      }
    } catch { /* best-effort */ }

    recs.sort((a, b) => b.priority - a.priority);
    return { window: { days }, generatedAt: new Date().toISOString(), recommendations: recs };
  }
}
