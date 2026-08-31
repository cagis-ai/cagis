import { Injectable } from "@nestjs/common";
import { InjectModel } from "@nestjs/sequelize";
import { QueryTypes } from "sequelize";
import { Approval, Org, User } from "../models";
import { DETECTORS } from "../dlp/detectors";

// Consolidated SECURITY & COMPLIANCE POSTURE for the CISO/security/compliance overview. One read →
// headline KPIs + daily trends + top-risk rollups, aggregated in SQL (org-scoped, windowed). The
// chain-integrity badges and the compliance-framework crosswalk are fetched by the page from the
// existing /approvals/verify, /audit-log/verify, and /compliance/coverage endpoints (kept separate so
// this stays a fast set of GROUP BYs). Metadata only — never a matched secret/prompt value.
@Injectable()
export class SecurityAnalyticsService {
  constructor(
    @InjectModel(Approval) private readonly approvals: typeof Approval,
    @InjectModel(Org) private readonly orgs: typeof Org,
    @InjectModel(User) private readonly users: typeof User,
  ) {}

  // detector id → category (secret vs pii). Built-ins are known; unknown/custom default to pii (the
  // conservative bucket for a coverage headline — a custom secret detector still shows in totals).
  private static CAT: Record<string, string> = Object.fromEntries(DETECTORS.map((d) => [d.id, d.category]));
  private cat(det: string): "secret" | "pii" { return SecurityAnalyticsService.CAT[det] === "secret" ? "secret" : "pii"; }

  async posture(orgId: string, daysIn: number) {
    const days = Math.min(365, Math.max(1, Number(daysIn) || 30));
    const since = new Date(Date.now() - days * 86400000);
    const to = new Date();
    const seq = this.approvals.sequelize!;
    const q = (sql: string) => seq.query(sql, { replacements: { org: orgId, since }, type: QueryTypes.SELECT }) as Promise<any[]>;

    const [decByDay, decTotals, blockedTools, riskyUsers, dlpByDay, dlpTotals, thByDay, thBySev] = await Promise.all([
      q(`SELECT to_char(date_trunc('day', created_at),'YYYY-MM-DD') AS day, status, count(*)::int AS n
         FROM approvals WHERE org_id=:org AND created_at>=:since GROUP BY 1,2`),
      q(`SELECT status, coalesce(risk,'unknown') AS risk, count(*)::int AS n
         FROM approvals WHERE org_id=:org AND created_at>=:since GROUP BY 1,2`),
      q(`SELECT coalesce(nullif(tool_name,''),'(unknown)') AS tool, count(*)::int AS n
         FROM approvals WHERE org_id=:org AND created_at>=:since AND status='deny' GROUP BY 1 ORDER BY 2 DESC LIMIT 8`),
      q(`SELECT user_id,
           count(*) FILTER (WHERE status='deny')::int AS denies,
           count(*) FILTER (WHERE risk='high')::int AS highs,
           count(*)::int AS total
         FROM approvals WHERE org_id=:org AND created_at>=:since AND user_id IS NOT NULL
         GROUP BY 1 HAVING count(*) FILTER (WHERE status='deny') > 0 OR count(*) FILTER (WHERE risk='high') > 0
         ORDER BY denies DESC, highs DESC LIMIT 8`),
      q(`SELECT to_char(date_trunc('day', ts),'YYYY-MM-DD') AS day, detector, sum(count)::int AS n
         FROM detections WHERE org_id=:org AND ts>=:since GROUP BY 1,2`),
      q(`SELECT detector, sum(count)::int AS n FROM detections WHERE org_id=:org AND ts>=:since GROUP BY 1 ORDER BY 2 DESC LIMIT 12`),
      q(`SELECT to_char(date_trunc('day', ts),'YYYY-MM-DD') AS day, kind, count(*)::int AS n
         FROM security_findings WHERE org_id=:org AND ts>=:since GROUP BY 1,2`),
      q(`SELECT kind, coalesce(severity,'unknown') AS severity, count(*)::int AS n
         FROM security_findings WHERE org_id=:org AND ts>=:since GROUP BY 1,2`),
    ]);

    // ---- daily buckets (zero-filled across the window so gaps render as gaps) ----
    const dayKeys: string[] = Array.from({ length: days }, (_, i) => {
      const d = new Date(to); d.setUTCDate(d.getUTCDate() - (days - 1 - i)); return d.toISOString().slice(0, 10);
    });
    const zero = () => Object.fromEntries(dayKeys.map((k) => [k, 0])) as Record<string, number>;

    const dAllow = zero(), dDeny = zero(), dAsk = zero();
    for (const r of decByDay as any[]) {
      const m = r.status === "deny" ? dDeny : r.status === "ask" ? dAsk : dAllow;
      if (r.day in m) m[r.day] += r.n;
    }
    const dSecret = zero(), dPii = zero();
    for (const r of dlpByDay as any[]) {
      const m = this.cat(r.detector) === "secret" ? dSecret : dPii;
      if (r.day in m) m[r.day] += r.n;
    }
    const dThreat = zero();
    for (const r of thByDay as any[]) if (r.day in dThreat) dThreat[r.day] += r.n;

    // ---- headline totals ----
    let allowed = 0, blocked = 0, review = 0;
    const risk = { low: 0, medium: 0, high: 0 };
    for (const r of decTotals as any[]) {
      if (r.status === "deny") blocked += r.n; else if (r.status === "ask") review += r.n; else allowed += r.n;
      if (r.risk === "low" || r.risk === "medium" || r.risk === "high") (risk as any)[r.risk] += r.n;
    }
    const decisionsTotal = allowed + blocked + review;

    let secrets = 0, pii = 0;
    for (const r of dlpTotals as any[]) { if (this.cat(r.detector) === "secret") secrets += r.n; else pii += r.n; }

    let injection = 0, mcp = 0;
    const sev = { critical: 0, high: 0, medium: 0, low: 0 };
    for (const r of thBySev as any[]) {
      if (r.kind === "injection") injection += r.n; else if (r.kind === "mcp") mcp += r.n;
      if (r.severity in sev) (sev as any)[r.severity] += r.n;
    }
    const threatsTotal = injection + mcp;

    // ---- resolve the risky-user identities (one query, no N+1) ----
    const uids = (riskyUsers as any[]).map((r) => r.user_id);
    const uRows = uids.length ? await this.users.findAll({ where: { id: uids as any }, attributes: ["id", "username", "email"] }) : [];
    const uMap = new Map(uRows.map((u) => [String(u.id), u.username || u.email || "unknown"]));
    const topRiskyUsers = (riskyUsers as any[]).map((r) => ({ user: uMap.get(String(r.user_id)) || "unknown", denies: r.denies, high: r.highs, total: r.total }));

    const org = await this.orgs.findByPk(orgId);
    const ks = (org?.killSwitch as any) || {};

    const series = (m: Record<string, number>) => dayKeys.map((k) => ({ day: k, value: m[k] }));

    return {
      window: { days, from: since.toISOString(), to: to.toISOString() },
      posture: {
        decisions: { total: decisionsTotal, allowed, blocked, review, blockRatePct: decisionsTotal ? +(100 * (blocked + review) / decisionsTotal).toFixed(1) : 0 },
        risk,
        dlp: { total: secrets + pii, secrets, pii },
        threats: { total: threatsTotal, injection, mcp, bySeverity: sev },
        killSwitch: { armed: !!ks.armed, at: ks.at || null, reason: ks.reason || null },
      },
      decisionsByDay: dayKeys.map((k) => ({ day: k, allow: dAllow[k], deny: dDeny[k], ask: dAsk[k] })),
      dlpByDay: dayKeys.map((k) => ({ day: k, secret: dSecret[k], pii: dPii[k] })),
      threatsByDay: series(dThreat),
      topBlockedTools: (blockedTools as any[]).map((r) => ({ tool: r.tool, count: r.n })),
      topRiskyUsers,
      topDetectors: (dlpTotals as any[]).map((r) => ({ detector: r.detector, category: this.cat(r.detector), count: r.n })),
    };
  }
}
