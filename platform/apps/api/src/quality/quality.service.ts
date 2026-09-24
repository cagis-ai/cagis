import { Injectable } from "@nestjs/common";
import { InjectModel } from "@nestjs/sequelize";
import { QueryTypes } from "sequelize";
import { AssetUsageEvent, QualityScore } from "../models";
import { generateId } from "../common/crypto";

// One derived quality judgement to persist. Produced by any evaluator (rule / LLM-judge / human) — the
// rule scorer below is the first caller; the Jev per-session judge (Phase 1b) and the GitHub PR scorer
// (Phase 2) write through the same record() path. `rationale` MUST already be redacted by the caller.
export type ScoreInput = {
  subjectType: string;
  subjectId: string;
  sessionId?: string | null;
  scoreType?: "score" | "yes_no" | "choice";
  value?: number | null;
  valueText?: string | null;
  confidence?: number | null;
  rubricId: string;
  rubricVersion?: number;
  rationale?: string | null;
  evaluator: string;
  evidence?: any;
  expiresAt?: Date | null;
};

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
  constructor(
    @InjectModel(AssetUsageEvent) private readonly assetUsage: typeof AssetUsageEvent,
    @InjectModel(QualityScore) private readonly scores: typeof QualityScore,
  ) {}

  private get db() {
    return this.assetUsage.sequelize!;
  }

  // Per-asset reliability rows (distinct sessions used vs. how many hit a tool error). Shared by the live
  // overview and the persisted rescore so both compute the same thing.
  private async assetRows(orgId: string, since: string): Promise<any[]> {
    return (await this.db.query(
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
       LIMIT 200`,
      { replacements: { org: orgId, since }, type: QueryTypes.SELECT },
    )) as any[];
  }

  // Generic write — every evaluator persists through here. Append-only (a subject's scores form a trend).
  async record(orgId: string, s: ScoreInput): Promise<void> {
    await this.scores.create({
      id: generateId(),
      orgId,
      subjectType: s.subjectType,
      subjectId: String(s.subjectId).slice(0, 300),
      sessionId: s.sessionId || null,
      scoreType: s.scoreType || "score",
      value: s.value ?? null,
      valueText: s.valueText || null,
      confidence: s.confidence ?? null,
      rubricId: s.rubricId,
      rubricVersion: s.rubricVersion ?? 1,
      rationale: s.rationale || null,
      evaluator: s.evaluator,
      evidence: s.evidence ?? null,
      ts: new Date(),
      expiresAt: s.expiresAt || null,
    } as any);
  }

  // Rule scorer (deterministic, model-free): persist the current per-asset reliability score for each
  // skill/plugin/subagent. Append-only snapshot → an asset's reliability is trendable over time.
  async rescore(orgId: string, days = 30): Promise<{ scored: number; windowDays: number }> {
    const d = Math.min(365, Math.max(1, Number(days) || 30));
    const since = new Date(Date.now() - d * 86400000).toISOString();
    const assets = await this.assetRows(orgId, since);
    for (const a of assets) {
      const ses = Number(a.sessions) || 0;
      const es = Number(a.error_sessions) || 0;
      const errorRate = ses ? es / ses : 0;
      await this.record(orgId, {
        subjectType: "asset",
        subjectId: `${a.kind}:${a.name}`,
        scoreType: "score",
        value: Math.round((1 - errorRate) * 100),
        rubricId: "asset_reliability",
        rubricVersion: 1,
        evaluator: "rule:reliability@v1",
        evidence: { sessions: ses, errorSessions: es, errorRate: Number(errorRate.toFixed(3)), windowDays: d },
      });
    }
    return { scored: assets.length, windowDays: d };
  }

  // Read persisted scores. With no subjectId → the LATEST score per subject (a scoreboard); with a
  // subjectId → that subject's full trend (newest first). Org-scoped.
  async listScores(orgId: string, opts: { subjectType?: string; subjectId?: string; limit?: number } = {}) {
    const limit = Math.min(500, Math.max(1, Number(opts.limit) || 100));
    const where: any = { org: orgId, limit };
    const cols = "subject_type AS \"subjectType\", subject_id AS \"subjectId\", session_id AS \"sessionId\", score_type AS \"scoreType\", value, value_text AS \"valueText\", confidence, rubric_id AS \"rubricId\", rubric_version AS \"rubricVersion\", evaluator, evidence, ts";
    let sql: string;
    if (opts.subjectId) {
      where.st = opts.subjectType || "asset";
      where.sid = String(opts.subjectId).slice(0, 300);
      sql = `SELECT ${cols} FROM quality_scores WHERE org_id = :org AND subject_type = :st AND subject_id = :sid ORDER BY ts DESC LIMIT :limit`;
    } else {
      const stFilter = opts.subjectType ? "AND subject_type = :st" : "";
      if (opts.subjectType) where.st = opts.subjectType;
      sql = `SELECT DISTINCT ON (subject_type, subject_id) ${cols}
             FROM quality_scores WHERE org_id = :org ${stFilter}
             ORDER BY subject_type, subject_id, ts DESC LIMIT :limit`;
    }
    const rows = (await this.db.query(sql, { replacements: where, type: QueryTypes.SELECT })) as any[];
    return rows.map((r) => ({ ...r, value: r.value == null ? null : Number(r.value), confidence: r.confidence == null ? null : Number(r.confidence) }));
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
    const assets = (await this.assetRows(orgId, since)).slice(0, 50);

    // Agent-output acceptance (Enterprise enrichment — cc_analytics; absent on Team plans).
    const [accept] = await this.db.query(
      `SELECT COALESCE(sum(tool_accepted),0) AS accepted, COALESCE(sum(tool_rejected),0) AS rejected
       FROM cc_analytics_days WHERE org_id = :org AND date >= :since`,
      { replacements: repl, type: QueryTypes.SELECT },
    );

    return buildOverview({ days: d, since }, s as any, assets as any, accept as any);
  }
}
