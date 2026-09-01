import { Injectable } from "@nestjs/common";
import { InjectModel } from "@nestjs/sequelize";
import { QueryTypes } from "sequelize";
import { AgentSession, User } from "../models";
import { WebhooksService } from "../webhooks/webhooks.service";

// Gate-coverage attestation (#3). The endpoint hook is advisory — a hostile/stripped endpoint can skip
// it. We can't PREVENT that from the server, but we make it VISIBLE: enroll each session (SessionStart
// beacon), correlate gate decisions to it, and flag any session/user that is clearly active yet produced
// no gate decisions. A silent bypass becomes an audited, alertable coverage gap.
@Injectable()
export class SessionAttestationService {
  constructor(
    @InjectModel(AgentSession) private readonly sessions: typeof AgentSession,
    @InjectModel(User) private readonly users: typeof User,
    private readonly webhooks: WebhooksService,
  ) {}

  // Key by org + user + session so two distinct users in one org can never collide on a shared/guessed
  // sessionId (first-writer-wins would otherwise mis-attribute the gap). One session = one token = one
  // user, so this never splits a legitimate session's rows.
  private key(orgId: string, userId: string | null, sessionId: string) { return `${orgId}:${userId || "-"}:${String(sessionId).slice(0, 200)}`; }

  // SessionStart / SessionEnd beacon from the hook: enroll + heartbeat (or mark ended). Best-effort.
  async beacon(orgId: string, userId: string | null, d: { sessionId?: string; source?: string; cwd?: string; hookVersion?: string; ended?: boolean }) {
    const sessionId = String(d?.sessionId || "").slice(0, 200);
    if (!orgId || !sessionId) return { ok: false };
    const id = this.key(orgId, userId, sessionId);
    const now = new Date();
    const [row] = await this.sessions.findOrCreate({
      where: { id },
      defaults: { id, orgId, userId: userId || null, sessionId, source: (d.source || "claude-code").slice(0, 40), cwd: (d.cwd || "").slice(0, 500), hookVersion: (d.hookVersion || "").slice(0, 40), startedAt: now, lastSeenAt: now, decisionCount: 0 } as any,
    });
    const patch: any = { lastSeenAt: now };
    if (d.cwd) patch.cwd = String(d.cwd).slice(0, 500);
    if (d.hookVersion) patch.hookVersion = String(d.hookVersion).slice(0, 40);
    if (userId && !row.userId) patch.userId = userId;
    if (d.ended) patch.endedAt = now;
    await row.update(patch);
    // On a session that ENDS having produced zero gate decisions, alert: the hook enrolled but never
    // gated a tool — a coverage gap worth a SIEM signal. `row` is the PRE-update snapshot, so `!row.endedAt`
    // fires exactly once: a repeated end beacon (retried hook, or a hostile endpoint replaying it) sees the
    // already-persisted endedAt and is suppressed — one emit per session end, not N.
    if (d.ended && !row.endedAt && Number(row.decisionCount) === 0 && row.startedAt && (now.getTime() - new Date(row.startedAt).getTime()) > 60_000) {
      this.webhooks.deliver(orgId, "coverage.gap" as any, { kind: "silent_session", sessionId, user: row.userId || null, startedAt: row.startedAt, endedAt: now, reason: "session ended with no CAGIS gate decisions — the gate hook may be disabled or bypassed" }).catch(() => {});
    }
    return { ok: true };
  }

  // Bump a session on each gate decision (proves the hook is alive + gating). Upserts so a decision
  // enrolls the session even if the SessionStart beacon was missed. Fire-and-forget from the gate path.
  async recordDecision(orgId: string, userId: string | null, sessionId?: string, source?: string, cwd?: string) {
    const sid = String(sessionId || "").slice(0, 200);
    if (!orgId || !sid) return;
    const id = this.key(orgId, userId, sid);
    const now = new Date();
    try {
      const [row, created] = await this.sessions.findOrCreate({
        where: { id },
        defaults: { id, orgId, userId: userId || null, sessionId: sid, source: (source || "claude-code").slice(0, 40), cwd: (cwd || "").slice(0, 500), startedAt: now, lastSeenAt: now, lastDecisionAt: now, decisionCount: 1 } as any,
      });
      if (!created) await row.increment("decisionCount", { by: 1 }).then(() => row.update({ lastSeenAt: now, lastDecisionAt: now, ...(userId && !row.userId ? { userId } : {}) }));
    } catch { /* best-effort */ }
  }

  // Coverage posture: session/user rollups + the concrete gaps (ungoverned LLM users; enrolled-but-
  // silent sessions), for the CISO overview.
  async coverage(orgId: string, daysIn: number) {
    const days = Math.min(90, Math.max(1, Number(daysIn) || 14));
    const since = new Date(Date.now() - days * 86400000);
    const seq = this.sessions.sequelize!;
    const q = (sql: string) => seq.query(sql, { replacements: { org: orgId, since }, type: QueryTypes.SELECT }) as Promise<any[]>;

    const [sessRoll, userRoll, ungoverned, silent] = await Promise.all([
      q(`SELECT count(*)::int enrolled,
             count(*) FILTER (WHERE decision_count>0)::int gated,
             count(*) FILTER (WHERE ended_at IS NULL AND last_seen_at >= now() - interval '15 minutes')::int active,
             count(*) FILTER (WHERE ended_at IS NOT NULL)::int ended,
             count(*) FILTER (WHERE decision_count=0 AND (ended_at IS NOT NULL OR (last_seen_at - started_at) > interval '5 minutes'))::int silent
         FROM agent_sessions WHERE org_id=:org AND coalesce(last_seen_at, started_at) >= :since`),
      q(`WITH active AS (
             SELECT user_id FROM usage_events WHERE org_id=:org AND source='gateway' AND ts>=:since AND user_id IS NOT NULL
             UNION SELECT user_id FROM agent_sessions WHERE org_id=:org AND coalesce(last_seen_at,started_at)>=:since AND user_id IS NOT NULL
             UNION SELECT user_id FROM approvals WHERE org_id=:org AND created_at>=:since AND user_id IS NOT NULL),
           governed AS (SELECT DISTINCT user_id FROM approvals WHERE org_id=:org AND created_at>=:since AND user_id IS NOT NULL)
         SELECT (SELECT count(DISTINCT user_id)::int FROM active) active_users, (SELECT count(*)::int FROM governed) governed_users`),
      q(`SELECT u.user_id, count(*)::int llm_calls, max(u.ts) last_activity
         FROM usage_events u
         WHERE u.org_id=:org AND u.source='gateway' AND u.ts>=:since AND u.user_id IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM approvals a WHERE a.org_id=u.org_id AND a.user_id=u.user_id AND a.created_at>=:since)
         GROUP BY 1 ORDER BY 2 DESC LIMIT 20`),
      q(`SELECT session_id, user_id, started_at, last_seen_at, ended_at
         FROM agent_sessions
         WHERE org_id=:org AND coalesce(last_seen_at, started_at) >= :since AND decision_count = 0
           AND (ended_at IS NOT NULL OR (last_seen_at - started_at) > interval '5 minutes')
         ORDER BY coalesce(last_seen_at, started_at) DESC LIMIT 20`),
    ]);

    const uids = [...new Set([...(ungoverned as any[]).map((r) => r.user_id), ...(silent as any[]).map((r) => r.user_id)].filter(Boolean))];
    const uRows = uids.length ? await this.users.findAll({ where: { id: uids as any }, attributes: ["id", "username", "email"] }) : [];
    const nameOf = new Map(uRows.map((u) => [String(u.id), u.username || u.email || "unknown"]));

    const s = (sessRoll as any[])[0] || {}; const u = (userRoll as any[])[0] || {};
    const activeUsers = u.active_users || 0, governedUsers = u.governed_users || 0;
    return {
      window: { days },
      // `silent` uses the SAME >5min/ended predicate as the silent-session gaps list below, so the
      // headline count never over-reports benign just-started sessions that simply haven't gated yet.
      sessions: { enrolled: s.enrolled || 0, gated: s.gated || 0, active: s.active || 0, ended: s.ended || 0, silent: s.silent || 0 },
      users: { active: activeUsers, governed: governedUsers, ungoverned: Math.max(0, activeUsers - governedUsers) },
      coveragePct: activeUsers ? Math.round((100 * governedUsers) / activeUsers) : 100,
      gaps: [
        ...(ungoverned as any[]).map((r) => ({ kind: "ungoverned_user", user: nameOf.get(String(r.user_id)) || "unknown", llmCalls: r.llm_calls, lastActivity: r.last_activity })),
        ...(silent as any[]).map((r) => ({ kind: "silent_session", user: nameOf.get(String(r.user_id)) || "unknown", sessionId: r.session_id, startedAt: r.started_at, lastSeenAt: r.last_seen_at, ended: !!r.ended_at })),
      ],
    };
  }
}
