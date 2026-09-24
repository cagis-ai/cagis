import { Injectable } from "@nestjs/common";
import { InjectModel } from "@nestjs/sequelize";
import { QueryTypes } from "sequelize";
import { AssetUsageEvent } from "../models";

// Quality-evaluation layer — Phase 0: DETERMINISTIC, first-party quality signals derived from the
// governance/usage data CAGIS already captures (approvals, tool_outcomes, asset_usage_events, and the
// cc_analytics acceptance proxy when present). NO model, NO content, NO egress — pure arithmetic over
// existing rows, computed on read. Later phases add rubric/LLM-judge scores in a persisted table; this
// phase establishes the "how well, not just how much" surface with zero privacy cost.
//
// Signals:
//  • Session health   — clean-session rate (0 gate-denials AND 0 tool-errors), avg denials/errors per session.
//  • Asset reliability — per skill/plugin(MCP)/subagent, the share of its sessions that hit a tool error.
//  • Agent acceptance  — tool_accepted / (accepted+rejected) from cc_analytics (Enterprise enrichment; optional).

export type QualityOverview = ReturnType<typeof buildOverview>;

// Pure transform: raw SQL aggregate rows → the scored overview. No I/O — unit-testable. All scores are
// deterministic 0-100 (higher = better); null when there's no data to score (never a misleading zero).
export function buildOverview(
  window: { days: number; since: string },
  s: { sessions?: any; clean?: any; denials?: any; errors?: any } | null,
  assets: { kind: string; name: string; sessions?: any; error_sessions?: any }[],
  accept: { accepted?: any; rejected?: any } | null,
) {
  const sessions = Number(s?.sessions) || 0;
  const clean = Number(s?.clean) || 0;
  const denials = Number(s?.denials) || 0;
  const errors = Number(s?.errors) || 0;
  const cleanRate = sessions ? clean / sessions : null;

  const acc = Number(accept?.accepted) || 0;
  const rej = Number(accept?.rejected) || 0;
  const accTotal = acc + rej;

  return {
    window,
    sessionHealth: {
      sessions,
      cleanSessions: clean,
      cleanRate,
      // Headline score = % of sessions that ran clean (no denial, no tool error). null when no sessions.
      score: sessions ? Math.round(cleanRate! * 100) : null,
      avgDenialsPerSession: sessions ? Number((denials / sessions).toFixed(2)) : 0,
      avgErrorsPerSession: sessions ? Number((errors / sessions).toFixed(2)) : 0,
    },
    assetReliability: (assets || []).map((a) => {
      const ses = Number(a.sessions) || 0;
      const es = Number(a.error_sessions) || 0;
      const errorRate = ses ? es / ses : 0;
      return {
        kind: a.kind,
        name: a.name,
        sessions: ses,
        errorSessions: es,
        errorRate: Number(errorRate.toFixed(3)),
        score: Math.round((1 - errorRate) * 100), // 100 = no error-hitting sessions
      };
    }),
    agentAcceptance: accTotal
      ? { available: true as const, accepted: acc, rejected: rej, rate: Number((acc / accTotal).toFixed(3)), score: Math.round((acc / accTotal) * 100) }
      : { available: false as const },
  };
}

@Injectable()
export class QualityService {
  constructor(@InjectModel(AssetUsageEvent) private readonly assetUsage: typeof AssetUsageEvent) {}

  private get db() {
    return this.assetUsage.sequelize!;
  }

  // Org-scoped quality overview over the last `days` (clamped 1..365). Deterministic; read-only.
  async overview(orgId: string, days = 30): Promise<QualityOverview> {
    const d = Math.min(365, Math.max(1, Number(days) || 30));
    const since = new Date(Date.now() - d * 86400000).toISOString();
    const repl = { org: orgId, since };

    // Session health: the session universe (any governed/usage activity) with per-session denial + error counts.
    const [s] = await this.db.query(
      `WITH sess AS (
         SELECT session_id FROM approvals        WHERE org_id = :org AND created_at >= :since AND session_id IS NOT NULL AND session_id <> ''
         UNION SELECT session_id FROM tool_outcomes     WHERE org_id = :org AND ts         >= :since AND session_id IS NOT NULL AND session_id <> ''
         UNION SELECT session_id FROM asset_usage_events WHERE org_id = :org AND ts         >= :since AND session_id IS NOT NULL AND session_id <> ''
       ),
       den AS (
         SELECT session_id, count(*) n FROM approvals
         WHERE org_id = :org AND created_at >= :since AND status = 'deny' AND session_id IS NOT NULL AND session_id <> '' GROUP BY session_id
       ),
       err AS (
         SELECT session_id, count(*) n FROM tool_outcomes
         WHERE org_id = :org AND ts >= :since AND session_id IS NOT NULL AND session_id <> '' GROUP BY session_id
       )
       SELECT count(*)                                                                  AS sessions,
              count(*) FILTER (WHERE COALESCE(den.n,0)=0 AND COALESCE(err.n,0)=0)        AS clean,
              COALESCE(sum(den.n),0)                                                     AS denials,
              COALESCE(sum(err.n),0)                                                     AS errors
       FROM sess LEFT JOIN den USING (session_id) LEFT JOIN err USING (session_id)`,
      { replacements: repl, type: QueryTypes.SELECT },
    );

    // Asset reliability: per skill/mcp/subagent, distinct sessions used vs. how many hit a tool error.
    const assets = (await this.db.query(
      `WITH asset_sess AS (
         SELECT DISTINCT kind, name, session_id FROM asset_usage_events
         WHERE org_id = :org AND ts >= :since AND session_id IS NOT NULL AND session_id <> ''
       ),
       err_sess AS (
         SELECT DISTINCT session_id FROM tool_outcomes
         WHERE org_id = :org AND ts >= :since AND session_id IS NOT NULL AND session_id <> ''
       )
       SELECT a.kind, a.name,
              count(*)                                          AS sessions,
              count(*) FILTER (WHERE e.session_id IS NOT NULL)  AS error_sessions
       FROM asset_sess a LEFT JOIN err_sess e USING (session_id)
       GROUP BY a.kind, a.name
       ORDER BY (count(*) FILTER (WHERE e.session_id IS NOT NULL))::float / NULLIF(count(*),0) DESC, sessions DESC
       LIMIT 50`,
      { replacements: repl, type: QueryTypes.SELECT },
    )) as any[];

    // Agent-output acceptance (Enterprise enrichment — cc_analytics; absent on Team plans).
    const [accept] = await this.db.query(
      `SELECT COALESCE(sum(tool_accepted),0) AS accepted, COALESCE(sum(tool_rejected),0) AS rejected
       FROM cc_analytics_days WHERE org_id = :org AND date >= :since`,
      { replacements: repl, type: QueryTypes.SELECT },
    );

    return buildOverview({ days: d, since }, s as any, assets as any, accept as any);
  }
}
