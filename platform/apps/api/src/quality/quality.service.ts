import { BadRequestException, Injectable, Logger } from "@nestjs/common";
import { InjectModel } from "@nestjs/sequelize";
import { QueryTypes } from "sequelize";
import { AssetUsageEvent, QualityScore, Org, User } from "../models";
import { generateId, encryptSecret, decryptSecret } from "../common/crypto";
import { DlpService } from "../dlp/dlp.service";
import { Evaluator, SESSION_QUALITY_RUBRIC } from "./evaluator";
import { JevEvaluator } from "./jev.evaluator";
import { GithubConfig, FetchLike, collectRepo, scorePr, tallyReviewers, finalizeReviewer } from "./github.poller";
import { buildRoi, RoiAssumptions, RoiCounts } from "./roi";
import { recommendForScore, recommendModel } from "./recommend";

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

  // Is there ANY tool-error signal in the window to score assets against? Errors come from the tool_outcomes
  // table (errors-only), captured by the PostToolUse tool-outcome beacon. When the table is empty for the
  // window — e.g. the beacon isn't reporting from the endpoints yet — every asset would otherwise score a
  // misleading 100%. Treat that as UNMEASURED (null), never a perfect score. Signal = any session error OR
  // any asset error-session. Mirrors the "null, never a misleading zero" rule used for session health.
  const hasErrorSignal = errors > 0 || (assets || []).some((a) => (Number(a.error_sessions) || 0) > 0);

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
    // Whether asset reliability could be measured at all (there was error signal). The UI uses this to
    // explain null scores as "no error signal yet" rather than showing a misleading wall of 100%.
    errorSignal: hasErrorSignal,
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
        measured: hasErrorSignal,
        // 100 = no error-hitting sessions — but ONLY when there's error signal to compare against; null
        // (unmeasured) when the window has no tool-error data at all.
        score: hasErrorSignal ? Math.round((1 - errorRate) * 100) : null,
        // "How to improve" for this asset (null when clean/unmeasured) — same rules the scoreboards use.
        recommendation: recommendForScore("asset", hasErrorSignal ? Math.round((1 - errorRate) * 100) : null, { errorRate: Number(errorRate.toFixed(3)), errorSessions: es, sessions: ses }),
      };
    }),
    agentAcceptance: accTotal
      ? { available: true as const, accepted: acc, rejected: rej, rate: Number((acc / accTotal).toFixed(3)), score: Math.round((acc / accTotal) * 100) }
      : { available: false as const },
  };
}

// ── Phase 3 surfacing — pure, unit-testable transforms (no I/O) ────────────────────────────────────
// One per-user aggregate row (from SQL): distinct sessions, how many ran clean, total denials + errors.
type LbRow = { userId?: string; username?: string; email?: string; teamId?: string | null; teamName?: string | null; sessions: any; clean: any; denials: any; errors: any };

function finalizeLb<T extends { sessions: number; clean: number; denials: number; errors: number }>(rows: T[]) {
  return rows
    .map((r) => ({
      ...r,
      cleanSessions: r.clean,
      // Same headline as session health: % of a subject's sessions that ran with 0 denials AND 0 errors.
      score: r.sessions ? Math.round((r.clean / r.sessions) * 100) : null,
      avgDenials: r.sessions ? Number((r.denials / r.sessions).toFixed(2)) : 0,
      avgErrors: r.sessions ? Number((r.errors / r.sessions).toFixed(2)) : 0,
    }))
    .sort((a: any, b: any) => {
      // Worst first: lowest score leads (a null score — no sessions — sorts last), then most sessions,
      // then label as a STABLE tiebreaker so equal rows have a deterministic order (Postgres row order is
      // otherwise arbitrary — a flaky leaderboard for both the UI and tests).
      const sa = a.score == null ? 101 : a.score, sb = b.score == null ? 101 : b.score;
      if (sa !== sb) return sa - sb;
      if (a.sessions !== b.sessions) return b.sessions - a.sessions;
      return String(a.label).localeCompare(String(b.label));
    });
}

// Roll per-user aggregate rows up into the team-lead leaderboard, grouped by developer or by team.
export function buildLeaderboard(rows: LbRow[], groupBy: "user" | "team" = "user") {
  const norm = (rows || []).map((r) => ({
    userId: r.userId, username: r.username, email: r.email, teamId: r.teamId ?? null, teamName: r.teamName ?? null,
    sessions: Number(r.sessions) || 0, clean: Number(r.clean) || 0, denials: Number(r.denials) || 0, errors: Number(r.errors) || 0,
  }));
  if (groupBy === "team") {
    const map = new Map<string, any>();
    for (const r of norm) {
      const key = r.teamId || "__none__";
      let g = map.get(key);
      if (!g) { g = { key, label: r.teamName || "No team", kind: "team", members: 0, sessions: 0, clean: 0, denials: 0, errors: 0 }; map.set(key, g); }
      g.members++; g.sessions += r.sessions; g.clean += r.clean; g.denials += r.denials; g.errors += r.errors;
    }
    return finalizeLb([...map.values()]);
  }
  return finalizeLb(norm.map((r) => ({ key: r.userId, label: r.username || r.email || "unknown", email: r.email || null, kind: "user", team: r.teamName || null, sessions: r.sessions, clean: r.clean, denials: r.denials, errors: r.errors })));
}

// The deterministic Coach: turn one developer's own signals into a short, actionable nudge list. Rules
// only — no model, no content. Severity ∈ info | warn | good so the UI can tone each nudge.
export function buildNudges(m: { sessions: number; score: number | null; avgDenials: number; avgErrors: number; aiQuality: number | null }) {
  const n: { id: string; severity: "info" | "warn" | "good"; title: string; detail: string }[] = [];
  if (!m.sessions) {
    return [{ id: "no-activity", severity: "info" as const, title: "No recent sessions", detail: "No governed coding sessions were recorded for you in this window." }];
  }
  if (m.avgErrors >= 0.5) n.push({ id: "tool-errors", severity: "warn", title: "Frequent tool errors", detail: `Your sessions average ${m.avgErrors.toFixed(1)} failed tool calls. Repeated failures usually mean a config or approach fix — look at the tool that fails most and adjust.` });
  if (m.avgDenials >= 0.5) n.push({ id: "gate-denials", severity: "warn", title: "Often hitting policy denials", detail: `You average ${m.avgDenials.toFixed(1)} gate denials per session. These are policy blocks — review which actions are denied and adjust, or flag an over-strict rule to an admin.` });
  if (m.aiQuality != null && m.aiQuality < 60) n.push({ id: "ai-quality", severity: "warn", title: "AI-judged session quality is low", detail: `An AI reviewer scored your recent sessions ${m.aiQuality}/100 on reaching the goal. Try smaller, clearer steps and confirm each one before moving on.` });
  if (m.score != null && m.score >= 90 && m.sessions >= 5 && !n.length) n.push({ id: "clean", severity: "good", title: "Clean, healthy sessions", detail: `${m.score}% of your sessions ran with no denials and no tool errors. Keep it up.` });
  if (!n.length) n.push({ id: "steady", severity: "info", title: "Steady", detail: `${m.score ?? 0}% of your sessions ran clean. No standout issues this window.` });
  return n;
}

@Injectable()
export class QualityService {
  constructor(
    @InjectModel(AssetUsageEvent) private readonly assetUsage: typeof AssetUsageEvent,
    @InjectModel(QualityScore) private readonly scores: typeof QualityScore,
    @InjectModel(Org) private readonly orgs: typeof Org,
    @InjectModel(User) private readonly users: typeof User,
    private readonly dlp: DlpService,
  ) {}

  private readonly logger = new Logger(QualityService.name);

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

  // Whether the window has ANY tool-error signal (a non-empty errors-only tool_outcomes table). Shared by
  // the persisted rescore and mirrors the same gate buildOverview applies on read — so neither surfaces a
  // misleading "100% everywhere" when the tool-error beacon simply isn't reporting.
  private async hasErrorSignal(orgId: string, since: string): Promise<boolean> {
    const [row] = (await this.db.query(
      `SELECT EXISTS(SELECT 1 FROM tool_outcomes WHERE org_id = :org AND ts >= :since) AS has`,
      { replacements: { org: orgId, since }, type: QueryTypes.SELECT },
    )) as any[];
    return !!(row && row.has);
  }

  // Rule scorer (deterministic, model-free): persist the current per-asset reliability score for each
  // skill/plugin/subagent. Append-only snapshot → an asset's reliability is trendable over time. Gated on
  // error signal: when the window has NO tool errors at all, persisting value=100 for every asset would
  // both diverge from the live overview (which now reports null/unmeasured) and pollute the append-only
  // trend with fabricated 100s that become an artificial cliff once the beacon starts reporting. So skip.
  async rescore(orgId: string, days = 30): Promise<{ scored: number; windowDays: number; skipped?: string }> {
    const d = Math.min(365, Math.max(1, Number(days) || 30));
    const since = new Date(Date.now() - d * 86400000).toISOString();
    if (!(await this.hasErrorSignal(orgId, since))) return { scored: 0, windowDays: d, skipped: "no-error-signal" };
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
      // DISTINCT ON keeps the LATEST score per subject; the inner ORDER BY must lead with the DISTINCT ON
      // columns. Then re-order the deduped set NEWEST FIRST and cap — otherwise the LIMIT would keep an
      // arbitrary alphabetical-by-subject_id slice (e.g. 50 of 210 PRs ordered by "repo#num"), hiding the
      // most recent scores. The client re-sorts scoreboards (e.g. sessions worst-first) as it needs.
      sql = `SELECT * FROM (
               SELECT DISTINCT ON (subject_type, subject_id) ${cols}
               FROM quality_scores WHERE org_id = :org ${stFilter}
               ORDER BY subject_type, subject_id, ts DESC
             ) t ORDER BY t.ts DESC LIMIT :limit`;
    }
    const rows = (await this.db.query(sql, { replacements: where, type: QueryTypes.SELECT })) as any[];
    const mapped = rows.map((r) => ({ ...r, value: r.value == null ? null : Number(r.value), confidence: r.confidence == null ? null : Number(r.confidence) }));
    // Session scoreboard rows get a DYNAMIC "how to improve" recommendation derived from THAT session's own
    // governance signals (which tool errored most, which action was denied) — so it names the real problem
    // rather than a generic line. Everything else gets the deterministic per-row rec. Same recommend rules
    // (one source of truth). Best-effort: signal enrichment failing falls back to the generic session rec.
    if (!opts.subjectId && opts.subjectType === "session") {
      let sigs = new Map<string, any>();
      try { sigs = await this.sessionSignals(orgId, mapped.map((r) => String(r.subjectId))); }
      catch (e: any) { this.logger.debug(`sessionSignals failed org=${orgId}: ${String(e?.message || e)}`); }
      for (const r of mapped) {
        const sig = sigs.get(String(r.subjectId)) || { errors: 0, denials: 0, topErrorTool: null, topDenyTool: null };
        r.recommendation = recommendForScore("session", r.value, { ...(r.evidence || {}), ...sig });
      }
    } else {
      for (const r of mapped) r.recommendation = recommendForScore(r.subjectType, r.value, r.evidence);
    }
    return mapped;
  }

  // Per-session governance signals for dynamic session recommendations: total tool errors + denials and the
  // single most-offending tool of each, for a set of session ids. Metadata only (tool names + counts), one
  // batched query each. Org-scoped; ids de-duped and bounded.
  private async sessionSignals(orgId: string, sessionIds: string[]): Promise<Map<string, { errors: number; denials: number; topErrorTool: { name: string; count: number } | null; topDenyTool: { name: string; count: number } | null }>> {
    const out = new Map<string, { errors: number; denials: number; topErrorTool: { name: string; count: number } | null; topDenyTool: { name: string; count: number } | null }>();
    const ids = [...new Set((sessionIds || []).filter((s) => typeof s === "string" && s))].slice(0, 500);
    if (!ids.length) return out;
    const repl = { org: orgId, sids: ids };
    const [errRows, denRows] = await Promise.all([
      this.db.query(
        `SELECT session_id AS sid, tool_name AS tool, count(*)::int AS n FROM tool_outcomes
         WHERE org_id=:org AND session_id IN (:sids) AND session_id<>'' GROUP BY session_id, tool_name`,
        { replacements: repl, type: QueryTypes.SELECT },
      ) as Promise<any[]>,
      this.db.query(
        `SELECT session_id AS sid, tool_name AS tool, count(*)::int AS n FROM approvals
         WHERE org_id=:org AND status='deny' AND session_id IN (:sids) AND session_id<>'' GROUP BY session_id, tool_name`,
        { replacements: repl, type: QueryTypes.SELECT },
      ) as Promise<any[]>,
    ]);
    const ensure = (sid: string) => {
      let v = out.get(sid);
      if (!v) { v = { errors: 0, denials: 0, topErrorTool: null, topDenyTool: null }; out.set(sid, v); }
      return v;
    };
    for (const r of errRows) {
      const v = ensure(String(r.sid)); const n = Number(r.n) || 0; v.errors += n;
      if (r.tool && (!v.topErrorTool || n > v.topErrorTool.count)) v.topErrorTool = { name: String(r.tool), count: n };
    }
    for (const r of denRows) {
      const v = ensure(String(r.sid)); const n = Number(r.n) || 0; v.denials += n;
      if (r.tool && (!v.topDenyTool || n > v.topDenyTool.count)) v.topDenyTool = { name: String(r.tool), count: n };
    }
    return out;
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
    if (p?.apiKey) next.apiKeyEnc = encryptSecret(String(p.apiKey).trim()); // store encrypted (trimmed); never round-tripped
    if (p?.sampleRate !== undefined) next.sampleRate = Math.min(1, Math.max(0, Number(p.sampleRate) || 0));
    if (p?.retentionDays !== undefined) next.retentionDays = Math.min(365, Math.max(0, Number(p.retentionDays) || 0));
    // Fail closed: the judge is unusable without an endpoint (evaluatorFromPolicy returns null → "not-
    // configured"). Never persist enabled=true with an empty endpoint — reject so no caller (UI or API)
    // can land the org in that silently-broken state.
    if (next.enabled === true && !next.endpoint) throw new BadRequestException("endpoint required to enable the judge: choose a Provider (TypeSafe direct / jev-ai.pro) or set a custom https:// endpoint first");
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
    let lastError = ""; // surfaced only if NOTHING judged — so a TypeSafe outage / bad key is actionable, not a silent judged:0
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
      } catch (e: any) {
        // Best-effort: one bad session never blocks the batch — but record why (§4: diagnosable from logs).
        lastError = String(e?.message || "judge failed").slice(0, 200);
        this.logger.debug(`judge session failed org=${orgId} session=${sid}: ${lastError}`);
      }
    }
    // If not a single session was judged but sessions errored, surface an actionable reason (e.g.
    // "error: HTTP 401" = bad key, "HTTP 500" = TypeSafe down) instead of a silent, undiagnosable judged:0.
    if (judged === 0 && lastError) return { judged: 0, skipped: `error: ${lastError}` };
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
        for (const { pr, reviews, comments, threads } of collected) {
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
          tallyReviewers(reviewerTally, reviews, comments, threads);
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

  // Run every quality job for an org in one call — the single entry point an external cron drives (the
  // codebase has no in-process scheduler by design; connector syncs work the same way). Best-effort:
  // each job is isolated so one failing (or a disabled/unconfigured opt-in) never blocks the others.
  // Deterministic rescore always runs; the Jev judge and GitHub sync no-op with skipped:"disabled" when off.
  async runAll(orgId: string, opts: { days?: number } = {}): Promise<{ rescore: any; judge: any; github: any; errors: string[] }> {
    const days = Math.min(365, Math.max(1, Number(opts.days) || 30));
    const out: { rescore: any; judge: any; github: any; errors: string[] } = { rescore: null, judge: null, github: null, errors: [] };
    try { out.rescore = await this.rescore(orgId, days); } catch (e: any) { out.errors.push(`rescore: ${String(e?.message || e).slice(0, 200)}`); this.logger.debug(`runAll rescore failed org=${orgId}: ${String(e?.message || e)}`); }
    try { out.judge = await this.judgeSessions(orgId, { days }); } catch (e: any) { out.errors.push(`judge: ${String(e?.message || e).slice(0, 200)}`); this.logger.debug(`runAll judge failed org=${orgId}: ${String(e?.message || e)}`); }
    try { out.github = await this.syncGithubScores(orgId, { days }); } catch (e: any) { out.errors.push(`github: ${String(e?.message || e).slice(0, 200)}`); this.logger.debug(`runAll github failed org=${orgId}: ${String(e?.message || e)}`); }
    return out;
  }

  // ── ROI / value (exec-facing) ───────────────────────────────────────────────────────────────────
  // Deterministic governance + quality counts for ONE window [since, until). All org-scoped; mirrors the
  // existing posture()/leaderboard aggregates. Feeds the pure buildRoi transform. The detections and
  // security_findings tables are core models (always present), so their counts are real 0s, not null.
  private async roiCounts(orgId: string, since: string, until: string): Promise<RoiCounts> {
    const repl = { org: orgId, since, until };
    // Session health: distinct sessions, how many ran clean (0 denials AND 0 errors), how many hit ≥1 error.
    const [health] = (await this.db.query(
      `WITH sess AS (
         SELECT session_id FROM approvals         WHERE org_id=:org AND created_at>=:since AND created_at< :until AND session_id IS NOT NULL AND session_id<>''
         UNION SELECT session_id FROM tool_outcomes      WHERE org_id=:org AND ts        >=:since AND ts        < :until AND session_id IS NOT NULL AND session_id<>''
         UNION SELECT session_id FROM asset_usage_events WHERE org_id=:org AND ts        >=:since AND ts        < :until AND session_id IS NOT NULL AND session_id<>''
       ),
       den AS (SELECT session_id, count(*) n FROM approvals     WHERE org_id=:org AND created_at>=:since AND created_at< :until AND status='deny' AND session_id IS NOT NULL AND session_id<>'' GROUP BY session_id),
       err AS (SELECT session_id, count(*) n FROM tool_outcomes WHERE org_id=:org AND ts        >=:since AND ts        < :until                    AND session_id IS NOT NULL AND session_id<>'' GROUP BY session_id)
       SELECT count(*) AS sessions,
              count(*) FILTER (WHERE COALESCE(den.n,0)=0 AND COALESCE(err.n,0)=0) AS clean,
              count(*) FILTER (WHERE COALESCE(err.n,0)>0)                          AS error_sessions
       FROM sess s LEFT JOIN den USING (session_id) LEFT JOIN err USING (session_id)`,
      { replacements: repl, type: QueryTypes.SELECT },
    )) as any[];
    // Governance scalars: risky actions blocked (deny) / escalated to a human (ask); DLP detections
    // (SUM of per-row match counts) split into ALL caught vs the AUTO-REDACTED subset (mask/redact/
    // tokenize/block — a 'logged' detection is report-only, not auto-handled); threat findings (injection+mcp).
    const [gov] = (await this.db.query(
      `SELECT
         (SELECT count(*)               FROM approvals        WHERE org_id=:org AND created_at>=:since AND created_at< :until AND status='deny') AS denied,
         (SELECT count(*)               FROM approvals        WHERE org_id=:org AND created_at>=:since AND created_at< :until AND status='ask')  AS escalated,
         (SELECT COALESCE(SUM(count),0)  FROM detections       WHERE org_id=:org AND ts        >=:since AND ts        < :until)                   AS dlp_detections,
         (SELECT COALESCE(SUM(count),0)  FROM detections       WHERE org_id=:org AND ts        >=:since AND ts        < :until
                                              AND lower(action) IN ('mask','masked','redact','tokenize','block','blocked'))                       AS dlp_redactions,
         (SELECT count(*)               FROM security_findings WHERE org_id=:org AND ts        >=:since AND ts        < :until)                   AS threats`,
      { replacements: repl, type: QueryTypes.SELECT },
    )) as any[];
    // PR review coverage from the Phase-2 scores (latest per PR in the window).
    const [pr] = (await this.db.query(
      `WITH latest AS (
         SELECT DISTINCT ON (subject_id) subject_id, evidence FROM quality_scores
         WHERE org_id=:org AND subject_type='pr' AND ts>=:since AND ts< :until
         ORDER BY subject_id, ts DESC
       )
       SELECT count(*) AS prs,
              count(*) FILTER (WHERE (evidence->>'reviewed')::boolean)           AS reviewed,
              count(*) FILTER (WHERE (evidence->>'coderabbitReviewed')::boolean)  AS coderabbit
       FROM latest`,
      { replacements: repl, type: QueryTypes.SELECT },
    )) as any[];
    const n = (x: any) => Number(x) || 0;
    return {
      sessions: n(health?.sessions), cleanSessions: n(health?.clean), errorSessions: n(health?.error_sessions),
      deniedActions: n(gov?.denied), escalatedActions: n(gov?.escalated),
      dlpDetections: n(gov?.dlp_detections), dlpRedactions: n(gov?.dlp_redactions), threats: n(gov?.threats),
      prs: n(pr?.prs), reviewedPrs: n(pr?.reviewed), coderabbitPrs: n(pr?.coderabbit),
    };
  }

  // Exec-facing ROI/value summary: real governance + quality counts for the window, a session-health trend
  // vs the PRIOR equal window, and a DIRECTIONAL hours-saved estimate (real counts × explicit assumptions).
  // Deterministic, zero-egress, org-scoped. Complements usage/roi (cost/productivity) with the risk+quality story.
  async roi(orgId: string, opts: { days?: number; assumptions?: Partial<RoiAssumptions> } = {}) {
    const days = Math.min(365, Math.max(1, Number(opts.days) || 30));
    const now = Date.now();
    const since = new Date(now - days * 86400000).toISOString();
    const prevSince = new Date(now - 2 * days * 86400000).toISOString();
    const [cur, prev] = await Promise.all([
      this.roiCounts(orgId, since, new Date(now).toISOString()),
      this.roiCounts(orgId, prevSince, since),
    ]);
    return buildRoi({ days, since }, cur, prev, opts.assumptions as RoiAssumptions);
  }

  // ── Phase 3 surfacing — team-lead leaderboard + per-person Coach ────────────────────────────────
  // Per-user session-health aggregates (deterministic, zero-egress). Attributed by user_id across the
  // three session tables; `emails` (team scope) narrows to a member set (null = whole org).
  private async leaderboardRows(orgId: string, since: string, emails: string[] | null): Promise<any[]> {
    // Team scope: emails === null → whole org (admin, no team filter). A NON-null but EMPTY set is a real,
    // member-less team — it must match NOBODY (fail-closed), so short-circuit before touching SQL (an
    // `IN ()` would otherwise be a Postgres syntax error). Non-empty → a real WHERE row filter. This filter
    // MUST be a WHERE, not appended after the LEFT JOINs: a predicate in the err/den LEFT JOIN ON clause
    // only gates whether the optional row matches and never removes a preserved (in-scope) user row.
    if (emails && emails.length === 0) return [];
    const emailFilter = emails ? "WHERE u.email IN (:emails)" : "";
    return (await this.db.query(
      `WITH sess AS (
         SELECT user_id, session_id FROM approvals         WHERE org_id=:org AND created_at>=:since AND session_id IS NOT NULL AND session_id<>'' AND user_id IS NOT NULL
         UNION SELECT user_id, session_id FROM tool_outcomes      WHERE org_id=:org AND ts        >=:since AND session_id IS NOT NULL AND session_id<>'' AND user_id IS NOT NULL
         UNION SELECT user_id, session_id FROM asset_usage_events WHERE org_id=:org AND ts        >=:since AND session_id IS NOT NULL AND session_id<>'' AND user_id IS NOT NULL
       ),
       den AS (SELECT user_id, session_id, count(*) n FROM approvals     WHERE org_id=:org AND created_at>=:since AND status='deny' AND session_id IS NOT NULL AND session_id<>'' AND user_id IS NOT NULL GROUP BY user_id, session_id),
       err AS (SELECT user_id, session_id, count(*) n FROM tool_outcomes WHERE org_id=:org AND ts        >=:since                        AND session_id IS NOT NULL AND session_id<>'' AND user_id IS NOT NULL GROUP BY user_id, session_id)
       SELECT u.id AS "userId", u.username, u.email, u.team_id AS "teamId", t.name AS "teamName",
              count(*)                                                             AS sessions,
              count(*) FILTER (WHERE COALESCE(d.n,0)=0 AND COALESCE(e.n,0)=0)       AS clean,
              COALESCE(sum(d.n),0)                                                  AS denials,
              COALESCE(sum(e.n),0)                                                  AS errors
       FROM sess s
       JOIN users u ON u.id = s.user_id AND u.org_id = :org
       LEFT JOIN teams t ON t.id = u.team_id
       LEFT JOIN den d ON d.user_id = s.user_id AND d.session_id = s.session_id
       LEFT JOIN err e ON e.user_id = s.user_id AND e.session_id = s.session_id
       ${emailFilter}
       GROUP BY u.id, u.username, u.email, u.team_id, t.name`,
      { replacements: { org: orgId, since, ...(emails ? { emails } : {}) }, type: QueryTypes.SELECT },
    )) as any[];
  }

  // Team-lead view: quality rolled up by developer or by team, worst-first. `emails` comes from the
  // caller's team scope (resolveTeamScope): null = whole org (admin), else the led-teams' member set.
  async leaderboard(orgId: string, opts: { days?: number; groupBy?: "user" | "team"; emails?: string[] | null } = {}) {
    const d = Math.min(365, Math.max(1, Number(opts.days) || 30));
    const since = new Date(Date.now() - d * 86400000).toISOString();
    const groupBy = opts.groupBy === "team" ? "team" : "user";
    const rows = await this.leaderboardRows(orgId, since, opts.emails ?? null);
    return { window: { days: d, since }, groupBy, rows: buildLeaderboard(rows as any, groupBy) };
  }

  // Latest AI-judged (Jev) session quality for one employee — avg of their most-recent-per-session scores.
  // Null when the judge isn't in use / no scores for them. Enriches the Coach view; never required.
  private async latestAiQuality(orgId: string, email?: string | null): Promise<number | null> {
    if (!email) return null;
    const rows = (await this.db.query(
      `SELECT AVG(value) AS v FROM (
         SELECT DISTINCT ON (subject_id) value FROM quality_scores
         WHERE org_id=:org AND subject_type='session' AND evidence->>'employee'=:email AND value IS NOT NULL
         ORDER BY subject_id, ts DESC
       ) q`,
      { replacements: { org: orgId, email }, type: QueryTypes.SELECT },
    )) as any[];
    const v = rows[0]?.v;
    return v == null ? null : Math.round(Number(v));
  }

  // Per-person Coach (self-service). Derives the caller's OWN session health from user_id, enriches with
  // their AI-judged quality when present, and returns deterministic, actionable nudges. No content, no egress.
  async coach(orgId: string, userId: string, opts: { days?: number } = {}) {
    const d = Math.min(365, Math.max(1, Number(opts.days) || 30));
    const since = new Date(Date.now() - d * 86400000).toISOString();
    const [row] = (await this.db.query(
      `WITH sess AS (
         SELECT session_id FROM approvals         WHERE org_id=:org AND user_id=:uid AND created_at>=:since AND session_id IS NOT NULL AND session_id<>''
         UNION SELECT session_id FROM tool_outcomes      WHERE org_id=:org AND user_id=:uid AND ts        >=:since AND session_id IS NOT NULL AND session_id<>''
         UNION SELECT session_id FROM asset_usage_events WHERE org_id=:org AND user_id=:uid AND ts        >=:since AND session_id IS NOT NULL AND session_id<>''
       ),
       den AS (SELECT session_id, count(*) n FROM approvals     WHERE org_id=:org AND user_id=:uid AND created_at>=:since AND status='deny' AND session_id IS NOT NULL AND session_id<>'' GROUP BY session_id),
       err AS (SELECT session_id, count(*) n FROM tool_outcomes WHERE org_id=:org AND user_id=:uid AND ts        >=:since                        AND session_id IS NOT NULL AND session_id<>'' GROUP BY session_id)
       SELECT count(*) AS sessions,
              count(*) FILTER (WHERE COALESCE(d.n,0)=0 AND COALESCE(e.n,0)=0) AS clean,
              COALESCE(sum(d.n),0) AS denials, COALESCE(sum(e.n),0) AS errors
       FROM sess s LEFT JOIN den d USING (session_id) LEFT JOIN err e USING (session_id)`,
      { replacements: { org: orgId, uid: userId, since }, type: QueryTypes.SELECT },
    )) as any[];
    const me = await this.users.findByPk(userId).catch(() => null);
    const sessions = Number(row?.sessions) || 0, clean = Number(row?.clean) || 0, denials = Number(row?.denials) || 0, errors = Number(row?.errors) || 0;
    const score = sessions ? Math.round((clean / sessions) * 100) : null;
    const avgDenials = sessions ? denials / sessions : 0;
    const avgErrors = sessions ? errors / sessions : 0;
    const aiQuality = await this.latestAiQuality(orgId, (me as any)?.email);
    const modelEfficiency = await this.modelEfficiency(orgId, userId, (me as any)?.email, since, { cleanRate: score == null ? null : score / 100, errorRate: avgErrors });
    return {
      window: { days: d, since },
      subject: (me as any)?.username || (me as any)?.email || "you",
      sessions, cleanSessions: clean, score,
      avgDenials: Number(avgDenials.toFixed(2)), avgErrors: Number(avgErrors.toFixed(2)), aiQuality,
      nudges: buildNudges({ sessions, score, avgDenials, avgErrors, aiQuality }),
      modelEfficiency,
    };
  }

  // Per-developer model mix (metadata only: model id + token/cost totals, no content, no session tie) →
  // a "model used vs. what should have been used" recommendation. Best-effort: any failure returns nulls
  // rather than throwing into the Coach request. Joins usage_events by user_id OR email (OTEL rows key on
  // email; gateway rows on user_id) to catch the whole footprint.
  //
  // Counts each call ONCE: usage_events overlaps across sources (self-reported OTLP re-reports calls that
  // also traverse the gateway; the admin_api poller re-reports proxied calls). So aggregate from a SINGLE
  // source — prefer an authoritative one (gateway/admin_api) with the most token volume, else the busiest
  // source (otel) for token-only shares. Dollar figures come only from an authoritative source; OTLP cost
  // is never summed into spend (mirrors AUTHORITATIVE_COST_SOURCES in usage.service).
  private async modelEfficiency(
    orgId: string, userId: string, email: string | null | undefined, since: string,
    q: { cleanRate: number | null; errorRate: number | null },
  ): Promise<{ used: string; premiumShare: number; economyShare: number; savedUsd: number; suggestion: { severity: string; title: string; detail: string } | null }> {
    const empty = { used: "", premiumShare: 0, economyShare: 0, savedUsd: 0, suggestion: null };
    try {
      const rows = (await this.db.query(
        `SELECT source, model,
                COALESCE(sum(COALESCE(input_tokens,0)+COALESCE(output_tokens,0)),0) AS tokens,
                COALESCE(sum(cost_usd),0)  AS cost,
                COALESCE(sum(saved_usd),0) AS saved
         FROM usage_events
         WHERE org_id=:org AND ts>=:since AND model IS NOT NULL AND model<>''
           AND (user_id=:uid OR (:email <> '' AND lower(user_email)=lower(:email)))
         GROUP BY source, model`,
        { replacements: { org: orgId, uid: userId, email: email || "", since }, type: QueryTypes.SELECT },
      )) as any[];
      if (!rows.length) return empty;

      const AUTH = new Set(["gateway", "admin_api"]);
      const tokensBySource = new Map<string, number>();
      for (const r of rows) tokensBySource.set(r.source, (tokensBySource.get(r.source) || 0) + Number(r.tokens || 0));
      const byTokensDesc = (a: [string, number], b: [string, number]) => b[1] - a[1];
      const authoritativeSrc = [...tokensBySource].filter(([s, t]) => AUTH.has(s) && t > 0).sort(byTokensDesc)[0]?.[0];
      const busiestSrc = [...tokensBySource].sort(byTokensDesc)[0]?.[0];
      const chosen = authoritativeSrc ?? busiestSrc;
      if (!chosen) return empty;
      const authoritative = AUTH.has(chosen);

      const models = rows.filter((r) => r.source === chosen)
        // Dollar figure only from an authoritative source — zero the cost for token-only (OTLP) so the
        // recommendation cites no (forgeable/uncounted) spend, only the token-weighted mix.
        .map((r) => ({ model: r.model, tokens: Number(r.tokens || 0), costUsd: authoritative ? Number(r.cost || 0) : 0 }));
      // Routing savings are only ever written on gateway rows → summing those never double-counts.
      const savedUsd = rows.filter((r) => r.source === "gateway").reduce((s, r) => s + Number(r.saved || 0), 0);
      const rec = recommendModel({ models, cleanRate: q.cleanRate, errorRate: q.errorRate, savedUsd });
      return { used: rec.used, premiumShare: rec.premiumShare, economyShare: rec.economyShare, savedUsd: Number(savedUsd.toFixed(2)), suggestion: rec.suggestion };
    } catch (e: any) {
      this.logger.debug(`modelEfficiency failed org=${orgId} user=${userId}: ${String(e?.message || e)}`);
      return empty;
    }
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
