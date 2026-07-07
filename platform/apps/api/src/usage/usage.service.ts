import { Injectable } from "@nestjs/common";
import { InjectModel } from "@nestjs/sequelize";
import { UsageEvent, CcAnalyticsDay } from "../models";
import { generateId } from "../common/crypto";
import { Op, fn, col, literal } from "sequelize";

// Cost authority: only gateway-proxied (service-secret) and provider-admin-API rows carry
// trustworthy cost. Self-reported OTLP (source="otel") is NEVER summed into spend/budget — a
// client could otherwise forge org spend and trip the org-wide budget block (DoS), and it would
// double-count calls that also traverse the gateway.
const AUTHORITATIVE_COST_SOURCES = ["gateway", "admin_api"];

// Usage/cost tracking. Scaffold ingests Claude Code OTLP token metrics; provider admin-API
// pollers (Anthropic/OpenAI/Cursor/GitHub) for org-wide spend come later.
@Injectable()
export class UsageService {
  constructor(
    @InjectModel(UsageEvent) private readonly events: typeof UsageEvent,
    @InjectModel(CcAnalyticsDay) private readonly ccDays: typeof CcAnalyticsDay,
  ) {}

  // Minimal, tolerant OTLP/HTTP metrics parse → UsageEvent rows (claude_code.token.usage).
  // tokenEmail/userId come from the authenticated agent token (one token = one employee), NOT from
  // the caller-supplied OTLP attributes — so a client can't attribute its usage to a colleague.
  async ingestOtlp(orgId: string, tokenEmail: string | null, body: any, userId: string | null = null): Promise<number> {
    const now = new Date();
    const rows: any[] = [];
    for (const rm of body?.resourceMetrics || []) {
      for (const sm of rm?.scopeMetrics || []) {
        for (const m of sm?.metrics || []) {
          if (m?.name !== "claude_code.token.usage") continue;
          const dps = m?.sum?.dataPoints || m?.gauge?.dataPoints || [];
          for (const dp of dps) {
            const attrs: any = {};
            for (const a of dp?.attributes || []) attrs[a.key] = a.value?.stringValue ?? a.value?.intValue ?? a.value?.doubleValue;
            const val = Number(dp?.asInt ?? dp?.asDouble ?? 0);
            const type = String(attrs.type || "input");
            const model = attrs.model || null;
            const inputTokens = type === "input" ? val : 0;
            const outputTokens = type === "output" ? val : 0;
            const cacheReadTokens = type === "cacheRead" ? val : 0;
            const cacheWriteTokens = type === "cacheCreation" ? val : 0;
            rows.push({
              id: generateId(), orgId, ts: now, provider: "claude_code", source: "otel",
              userId: userId || null,
              userEmail: tokenEmail || null, // token-derived, not the forgeable OTLP user.email attr
              model, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens,
              // NOT cost-authoritative: self-reported telemetry stays at cost 0 so it can't forge
              // org spend / trip budgets, and can't double-count calls that also hit the gateway.
              costUsd: 0,
              channel: "cli",
              meta: null,
            });
            if (rows.length >= 5000) break; // DoS guard
          }
        }
      }
    }
    if (rows.length) await this.events.bulkCreate(rows);
    return rows.length;
  }

  // One LLM call proxied by the Reins LLM gateway → one usage_events row (source="gateway").
  // Cost is computed gateway-side (pricing table) and passed in; we clamp/validate here. This is
  // the metering feed for the Usage dashboard (and, later, per-org budgets).
  async recordGatewayUsage(orgId: string, userEmail: string | null, rec: any, userId: string | null = null): Promise<void> {
    const int = (v: any) => { const n = Math.trunc(Number(v)); return Number.isFinite(n) && n > 0 ? n : 0; };
    const money = (v: any) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Number(n.toFixed(6)) : 0; };
    const dedupeKey = rec?.dedupe_key ? String(rec.dedupe_key).slice(0, 200) : null;
    try {
      await this.events.create({
        id: generateId(), orgId, ts: new Date(), dedupeKey,
        provider: String(rec?.providerType || "anthropic").slice(0, 40),
        source: "gateway",
        userId: userId || null,
        userEmail: userEmail || null,
        model: rec?.model ? String(rec.model).slice(0, 200) : null,
        inputTokens: int(rec?.input_tokens), outputTokens: int(rec?.output_tokens),
        cacheReadTokens: int(rec?.cache_read_tokens), cacheWriteTokens: int(rec?.cache_write_tokens),
        costUsd: money(rec?.cost_usd), channel: String(rec?.channel || "cli").slice(0, 20),
        meta: {
          providerName: rec?.provider || null, latencyMs: int(rec?.latency_ms), costMatched: rec?.cost_matched !== false,
          outcome: String(rec?.outcome || "ok").slice(0, 20), status: int(rec?.status), attempts: int(rec?.attempts) || 1,
          error: rec?.error ? String(rec.error).slice(0, 300) : null,
        },
      } as any);
    } catch (e: any) {
      // Idempotent: the gateway spool may re-send a record after a transient failure. The partial
      // unique index on (org_id, dedupe_key) rejects the duplicate — swallow it so retries are safe.
      if (dedupeKey && (e?.name === "SequelizeUniqueConstraintError" || e?.original?.code === "23505" || /unique/i.test(String(e?.message)))) return;
      throw e;
    }
  }

  // Spend (USD) this calendar month for the org, and for one user within it. Powers budget checks.
  async spend(orgId: string, userEmail: string | null): Promise<{ orgUsd: number; userUsd: number; since: Date }> {
    const now = new Date();
    const since = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    // Budget-authoritative sources only — never self-reported OTLP (forgeable → DoS / double-count).
    const rows = await this.events.findAll({ where: { orgId, ts: { [Op.gte]: since }, source: { [Op.in]: AUTHORITATIVE_COST_SOURCES } }, attributes: ["userEmail", "costUsd"] });
    let orgUsd = 0, userUsd = 0;
    for (const r of rows) {
      const c = Number(r.costUsd || 0);
      orgUsd += c;
      if (userEmail && r.userEmail === userEmail) userUsd += c;
    }
    return { orgUsd, userUsd, since };
  }

  // Pure budget decision. `blocked` only when over AND policy.onExceed !== "warn". Returned to the
  // gateway (via /v1/routing) so it can refuse a call before proxying, or just flag it (warn mode).
  budgetVerdict(policy: any, orgUsd: number, userUsd: number) {
    if (!policy?.enabled) return { enabled: false, blocked: false, over: false };
    const orgLimit = Number.isFinite(policy.monthlyUsdLimit) ? policy.monthlyUsdLimit : null;
    const userLimit = Number.isFinite(policy.perUserMonthlyUsdLimit) ? policy.perUserMonthlyUsdLimit : null;
    const orgOver = orgLimit != null && orgUsd >= orgLimit;
    const userOver = userLimit != null && userUsd >= userLimit;
    const over = orgOver || userOver;
    const hardBlock = policy.onExceed !== "warn";
    const round2 = (n: number) => Math.round(n * 100) / 100;
    return {
      enabled: true, over, blocked: over && hardBlock, onExceed: hardBlock ? "block" : "warn",
      reason: over ? (orgOver ? `Org monthly LLM budget of $${orgLimit} reached (spent ~$${round2(orgUsd)}).` : `Your monthly LLM budget of $${userLimit} reached (spent ~$${round2(userUsd)}).`) : null,
      orgSpendUsd: round2(orgUsd), orgLimitUsd: orgLimit, userSpendUsd: round2(userUsd), userLimitUsd: userLimit,
    };
  }

  // Daily spend/token buckets over a window — SQL GROUP BY (not JS reduce), for trend charts.
  // Optionally scoped to one developer. `costUsd` sums include gateway rows + priced OTLP rows.
  async timeseries(orgId: string, days = 30, opts: { userEmail?: string | null } = {}) {
    const since = new Date(Date.now() - days * 86400000);
    const where: any = { orgId, ts: { [Op.gte]: since } };
    if (opts.userEmail) where.userEmail = opts.userEmail;
    const dayBucket = fn("date_trunc", "day", col("ts"));
    const rows: any[] = await this.events.findAll({
      where,
      attributes: [
        [dayBucket, "day"],
        [fn("COALESCE", fn("SUM", col("input_tokens")), 0), "inputTokens"],
        [fn("COALESCE", fn("SUM", col("output_tokens")), 0), "outputTokens"],
        [fn("COALESCE", fn("SUM", col("cost_usd")), 0), "costUsd"],
        [fn("COUNT", literal("*")), "events"],
      ],
      group: [dayBucket],
      order: [[dayBucket, "ASC"]],
      raw: true,
    });
    return rows.map((r) => ({
      day: r.day, inputTokens: Number(r.inputTokens) || 0, outputTokens: Number(r.outputTokens) || 0,
      costUsd: Number(Number(r.costUsd || 0).toFixed(6)), events: Number(r.events) || 0,
    }));
  }

  // Leading value/ROI indicators (org-level, directional — NOT a performance score). Self-consistent
  // from Claude Code analytics (cost + productivity from the same rows): acceptance rate, cost per
  // merged PR / commit, tokens per session. Empty when no cc analytics (Team plan / visibility off).
  async valueIndicators(orgId: string, days = 30) {
    const since = new Date(Date.now() - days * 86400000);
    const agg: any = await this.ccDays.findOne({
      where: { orgId, date: { [Op.gte]: since } },
      attributes: [
        [fn("COALESCE", fn("SUM", col("commits")), 0), "commits"],
        [fn("COALESCE", fn("SUM", col("pull_requests")), 0), "pullRequests"],
        [fn("COALESCE", fn("SUM", col("tool_accepted")), 0), "accepted"],
        [fn("COALESCE", fn("SUM", col("tool_rejected")), 0), "rejected"],
        [fn("COALESCE", fn("SUM", col("num_sessions")), 0), "sessions"],
        [fn("COALESCE", fn("SUM", col("input_tokens")), 0), "inputTokens"],
        [fn("COALESCE", fn("SUM", col("output_tokens")), 0), "outputTokens"],
        [fn("COALESCE", fn("SUM", col("cost_usd")), 0), "costUsd"],
        [fn("COUNT", fn("DISTINCT", col("actor_email"))), "developers"],
      ],
      raw: true,
    });
    const num = (v: any) => Number(v) || 0;
    const commits = num(agg?.commits), prs = num(agg?.pullRequests), acc = num(agg?.accepted), rej = num(agg?.rejected);
    const sessions = num(agg?.sessions), tokens = num(agg?.inputTokens) + num(agg?.outputTokens), cost = num(agg?.costUsd), devs = num(agg?.developers);
    const div = (a: number, b: number) => (b > 0 ? Number((a / b).toFixed(2)) : null);
    return {
      days, hasData: commits + prs + sessions + cost > 0,
      developers: devs, commits, pullRequests: prs, sessions, costUsd: Number(cost.toFixed(2)),
      acceptanceRate: acc + rej > 0 ? Math.round((acc / (acc + rej)) * 100) : null,
      costPerPr: div(cost, prs), costPerCommit: div(cost, commits),
      tokensPerSession: sessions > 0 ? Math.round(tokens / sessions) : null,
      costPerActiveDev: div(cost, devs),
    };
  }

  // Distinct developer emails with any recorded usage in the window (for seat/utilization checks).
  async activeEmails(orgId: string, days = 30): Promise<string[]> {
    const since = new Date(Date.now() - days * 86400000);
    const rows: any[] = await this.events.findAll({
      where: { orgId, ts: { [Op.gte]: since }, userEmail: { [Op.ne]: null } },
      attributes: ["userEmail"], group: ["userEmail"], raw: true,
    });
    return rows.map((r) => r.userEmail).filter(Boolean);
  }

  // Per-developer rollup ranked by spend — the "who's heavy / who's light" leaderboard.
  // Team-level default lives in the UI; this is the drill-down data. Grouped by user_email
  // (the key shared with the productivity analytics tables).
  async leaderboard(orgId: string, days = 30, limit = 100) {
    const since = new Date(Date.now() - days * 86400000);
    const rows: any[] = await this.events.findAll({
      where: { orgId, ts: { [Op.gte]: since } },
      attributes: [
        "userEmail",
        [fn("COALESCE", fn("SUM", col("input_tokens")), 0), "inputTokens"],
        [fn("COALESCE", fn("SUM", col("output_tokens")), 0), "outputTokens"],
        [fn("COALESCE", fn("SUM", col("cost_usd")), 0), "costUsd"],
        [fn("COUNT", literal("*")), "events"],
      ],
      group: ["userEmail"],
      order: [[fn("SUM", col("cost_usd")), "DESC"]],
      limit: Math.min(Math.max(Number(limit) || 100, 1), 500),
      raw: true,
    });
    return rows.map((r) => ({
      userEmail: r.userEmail || null, inputTokens: Number(r.inputTokens) || 0, outputTokens: Number(r.outputTokens) || 0,
      costUsd: Number(Number(r.costUsd || 0).toFixed(6)), events: Number(r.events) || 0,
    }));
  }

  async summary(orgId: string, days = 30) {
    const since = new Date(Date.now() - days * 86400000);
    const rows = await this.events.findAll({ where: { orgId, ts: { [Op.gte]: since } } });
    let inTok = 0, outTok = 0, cost = 0;
    const byModel: Record<string, number> = {};
    for (const r of rows) {
      inTok += r.inputTokens || 0;
      outTok += r.outputTokens || 0;
      cost += Number(r.costUsd || 0);
      const k = r.model || "unknown";
      byModel[k] = (byModel[k] || 0) + (r.inputTokens || 0) + (r.outputTokens || 0);
    }
    return { events: rows.length, inputTokens: inTok, outputTokens: outTok, costUsd: Number(cost.toFixed(4)), byModel };
  }
}
