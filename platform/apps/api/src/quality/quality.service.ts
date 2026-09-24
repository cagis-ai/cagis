import { BadRequestException, Injectable } from "@nestjs/common";
import { InjectModel } from "@nestjs/sequelize";
import { QueryTypes } from "sequelize";
import { AssetUsageEvent, QualityScore, Org } from "../models";
import { generateId, encryptSecret, decryptSecret } from "../common/crypto";
import { DlpService } from "../dlp/dlp.service";
import { Evaluator, SESSION_QUALITY_RUBRIC } from "./evaluator";
import { JevEvaluator } from "./jev.evaluator";
import { GithubConfig, FetchLike, collectRepo, scorePr, tallyReviewers, finalizeReviewer } from "./github.poller";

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
    @InjectModel(Org) private readonly orgs: typeof Org,
    private readonly dlp: DlpService,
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

  // ---- Phase 1b: Jev/TypeSafe LLM-judge over REDACTED transcripts (opt-in, OFF by default) ----

  // Org config for the judge. The API key is WRITE-ONLY — never returned (only `hasKey`). Contracted
  // directly with TypeSafe under a DPA; scores redacted transcripts only.
  async getQualityPolicy(orgId: string): Promise<{ enabled: boolean; endpoint: string; sampleRate: number; retentionDays: number; hasKey: boolean }> {
    const org = await this.orgs.findByPk(orgId);
    const p = (org?.qualityPolicy as any) || {};
    return {
      enabled: p.enabled === true,
      endpoint: typeof p.endpoint === "string" ? p.endpoint : "",
      sampleRate: p.sampleRate != null ? Math.min(1, Math.max(0, Number(p.sampleRate))) : 1,
      retentionDays: Number(p.retentionDays) || 0,
      hasKey: !!p.apiKeyEnc,
    };
  }

  async setQualityPolicy(orgId: string, p: { enabled?: boolean; endpoint?: string; apiKey?: string; sampleRate?: number; retentionDays?: number }) {
    const org = await this.orgs.findByPk(orgId);
    const next: any = { ...((org?.qualityPolicy as any) || {}) };
    if (p?.enabled !== undefined) next.enabled = !!p.enabled;
    if (p?.endpoint !== undefined) {
      const url = String(p.endpoint || "").trim();
      if (url && !/^https:\/\//i.test(url)) throw new BadRequestException("endpoint must be an https:// URL");
      next.endpoint = url;
    }
    if (p?.apiKey) next.apiKeyEnc = encryptSecret(String(p.apiKey)); // store encrypted; never round-tripped
    if (p?.sampleRate !== undefined) next.sampleRate = Math.min(1, Math.max(0, Number(p.sampleRate) || 0));
    if (p?.retentionDays !== undefined) next.retentionDays = Math.min(365, Math.max(0, Number(p.retentionDays) || 0));
    await this.orgs.update({ qualityPolicy: next }, { where: { id: orgId } });
    return this.getQualityPolicy(orgId);
  }

  // Build the configured Jev evaluator from the org policy (decrypts the key). Null when not enabled/keyed.
  private async evaluatorFromPolicy(orgId: string): Promise<Evaluator | null> {
    const org = await this.orgs.findByPk(orgId);
    const p = (org?.qualityPolicy as any) || {};
    if (p.enabled !== true || !p.endpoint || !p.apiKeyEnc) return null;
    let apiKey = "";
    try { apiKey = decryptSecret(p.apiKeyEnc); } catch { return null; }
    return new JevEvaluator({ endpoint: String(p.endpoint), apiKey });
  }

  // Judge recent REDACTED sessions for overall quality and persist one session score each. Opt-in (policy
  // .enabled); the transcripts only exist for users whose forensic/hosted-visibility capture was on, so the
  // judge inherits that per-user gating. `evaluator` can be injected (tests); otherwise the org's Jev config
  // is used. Fail-safe: a session that can't be judged is skipped, never blocks the rest.
  async judgeSessions(orgId: string, opts: { days?: number; limit?: number } = {}, evaluator?: Evaluator): Promise<{ judged: number; skipped: string | number }> {
    const pol = await this.getQualityPolicy(orgId);
    if (!pol.enabled) return { judged: 0, skipped: "disabled" };
    const ev = evaluator || (await this.evaluatorFromPolicy(orgId));
    if (!ev) return { judged: 0, skipped: "not-configured" };

    const days = Math.min(365, Math.max(1, Number(opts.days) || 30));
    const from = new Date(Date.now() - days * 86400000).toISOString();
    const limit = Math.min(200, Math.max(1, Number(opts.limit) || 50));
    const list = await this.dlp.listSessions(orgId, { from, pageSize: limit });
    const sample = Math.min(1, Math.max(0, pol.sampleRate));

    let judged = 0;
    for (let i = 0; i < (list.rows || []).length; i++) {
      // Deterministic sampling by index (no RNG) so a sampleRate<1 still covers a stable subset.
      if (sample < 1 && (i + 1) / (list.rows as any[]).length > sample) continue;
      const s: any = list.rows[i];
      const sid = s?.sessionId;
      if (!sid) continue;
      try {
        const thread = await this.dlp.getSessionThread(orgId, sid, { withBodies: true });
        const text = (thread.turns || []).map((t: any) => `${t.surface || "turn"}: ${t.body || ""}`).join("\n").slice(0, 200_000);
        if (!text.trim()) continue;
        const r = await ev.evaluate(text, SESSION_QUALITY_RUBRIC);
        await this.record(orgId, {
          subjectType: "session",
          subjectId: sid,
          sessionId: sid,
          scoreType: SESSION_QUALITY_RUBRIC.scoreType,
          value: r.value,
          valueText: r.valueText,
          confidence: r.confidence,
          rubricId: SESSION_QUALITY_RUBRIC.id,
          rubricVersion: SESSION_QUALITY_RUBRIC.version,
          rationale: r.rationale, // null for Jev (no prose) — never model content
          evaluator: r.evaluator,
          evidence: { turns: (thread.turns || []).length, employee: s?.employee || null },
          expiresAt: pol.retentionDays ? new Date(Date.now() + pol.retentionDays * 86400000) : null,
        });
        judged++;
      } catch { /* best-effort: one bad session never blocks the batch */ }
    }
    return { judged, skipped: (list.rows || []).length - judged };
  }

  // ── GitHub / CodeRabbit PR-review scoring (Phase 2) ─────────────────────────────────────────────
  // Config for the poll-based scorer. The token is WRITE-ONLY — never returned (only `hasToken`). The
  // scorer stores counts/metadata only (never PR or comment body text), so nothing sensitive leaves.
  async getGithubPolicy(orgId: string): Promise<{ enabled: boolean; baseUrl: string; repos: string[]; lookbackDays: number; hasToken: boolean }> {
    const org = await this.orgs.findByPk(orgId);
    const p = (org?.githubPolicy as any) || {};
    return {
      enabled: p.enabled === true,
      baseUrl: typeof p.baseUrl === "string" && p.baseUrl ? p.baseUrl : "https://api.github.com",
      repos: Array.isArray(p.repos) ? p.repos : [],
      lookbackDays: p.lookbackDays != null ? Math.min(365, Math.max(1, Number(p.lookbackDays) || 30)) : 30,
      hasToken: !!p.tokenEnc,
    };
  }

  async setGithubPolicy(orgId: string, p: { enabled?: boolean; baseUrl?: string; token?: string; repos?: string[] | string; lookbackDays?: number }) {
    const org = await this.orgs.findByPk(orgId);
    const next: any = { ...((org?.githubPolicy as any) || {}) };
    if (p?.enabled !== undefined) next.enabled = !!p.enabled;
    if (p?.baseUrl !== undefined) {
      const url = String(p.baseUrl || "").trim();
      if (url && !/^https:\/\//i.test(url)) throw new BadRequestException("baseUrl must be an https:// URL (GitHub Enterprise base, or leave blank for github.com)");
      next.baseUrl = url; // blank → getGithubPolicy defaults to api.github.com
    }
    if (p?.token) next.tokenEnc = encryptSecret(String(p.token)); // store encrypted; never round-tripped
    if (p?.repos !== undefined) {
      const raw = Array.isArray(p.repos) ? p.repos : String(p.repos || "").split(/[\s,]+/);
      // Only accept well-formed "owner/name" slugs — rejects a full URL or an injection attempt.
      next.repos = raw.map((r) => String(r).trim()).filter((r) => /^[\w.-]+\/[\w.-]+$/.test(r)).slice(0, 100);
    }
    if (p?.lookbackDays !== undefined) next.lookbackDays = Math.min(365, Math.max(1, Number(p.lookbackDays) || 30));
    await this.orgs.update({ githubPolicy: next }, { where: { id: orgId } });
    return this.getGithubPolicy(orgId);
  }

  // Build the GitHub config (decrypts the token) from the org policy. Null when not enabled/keyed.
  private async githubConfigFromPolicy(orgId: string): Promise<GithubConfig | null> {
    const org = await this.orgs.findByPk(orgId);
    const p = (org?.githubPolicy as any) || {};
    if (p.enabled !== true || !p.tokenEnc) return null;
    let token = "";
    try { token = decryptSecret(p.tokenEnc); } catch { return null; }
    return { baseUrl: typeof p.baseUrl === "string" && p.baseUrl ? p.baseUrl : "https://api.github.com", token };
  }

  // Pull recent PRs for the configured repos and persist a deterministic `pr` score each, plus one
  // aggregated `reviewer` usefulness score per reviewer identity (CodeRabbit vs human devs). Opt-in;
  // no-op with {skipped:"disabled"} until configured + enabled. `deps` lets tests inject the fetch
  // (and/or a ready cfg) so no live GitHub call is made. Fail-safe: a bad repo/PR is skipped.
  async syncGithubScores(orgId: string, opts: { days?: number } = {}, deps: { fetchFn?: FetchLike; cfg?: GithubConfig } = {}): Promise<{ synced: number; reviewers: number; skipped?: string }> {
    const pol = await this.getGithubPolicy(orgId);
    if (!pol.enabled) return { synced: 0, reviewers: 0, skipped: "disabled" };
    if (!pol.repos.length) return { synced: 0, reviewers: 0, skipped: "no-repos" };
    const cfg = deps.cfg || (await this.githubConfigFromPolicy(orgId));
    if (!cfg) return { synced: 0, reviewers: 0, skipped: "not-configured" };

    const days = Math.min(365, Math.max(1, Number(opts.days) || pol.lookbackDays));
    const since = new Date(Date.now() - days * 86400000).toISOString();
    const reviewerTally = new Map<string, any>();
    let synced = 0;
    let lastError = ""; // surfaced only if NOTHING synced — so a bad token/rate-limit is actionable, not silent

    for (const repo of pol.repos.slice(0, 50)) {
      try {
        const collected = await collectRepo(cfg, repo, since, deps.fetchFn, { maxPrs: 50 });
        for (const { pr, reviews, comments } of collected) {
          const s = scorePr(pr, reviews, comments);
          await this.record(orgId, {
            subjectType: "pr",
            subjectId: `${repo}#${pr.number}`,
            scoreType: "score",
            value: s.value,
            rubricId: "pr_quality",
            rubricVersion: 1,
            evaluator: "github:rules",
            evidence: { repo, ...s.evidence }, // counts/booleans/hours only — never title/body
          });
          tallyReviewers(reviewerTally, reviews, comments);
          synced++;
        }
      } catch (e: any) { lastError = String(e?.message || "sync failed").slice(0, 200); /* best-effort: a bad repo never blocks the rest */ }
    }
    // If not a single PR scored but a repo errored, tell the admin why (e.g. "GitHub HTTP 401" = bad token)
    // instead of a misleading "scored 0". Status codes only — never a secret.
    if (synced === 0 && lastError) return { synced: 0, reviewers: reviewerTally.size, skipped: `error: ${lastError}` };

    for (const [login, tally] of reviewerTally) {
      const r = finalizeReviewer(login, tally);
      await this.record(orgId, {
        subjectType: "reviewer",
        subjectId: login,
        scoreType: "score",
        value: r.value,
        rubricId: "reviewer_usefulness",
        rubricVersion: 1,
        evaluator: "github:rules",
        evidence: r.evidence,
      });
    }
    return { synced, reviewers: reviewerTally.size };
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
