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
// k-anonymity floor: ROI / cohort breakdowns are suppressed below this many distinct developers so
// a tiny team can't be de-anonymized through "aggregates".
const ROI_KMIN = 3;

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

  // One LLM call proxied by the CAGIS LLM gateway → one usage_events row (source="gateway").
  // Cost is computed gateway-side (pricing table) and passed in; we clamp/validate here. This is
  // the metering feed for the Usage dashboard (and, later, per-org budgets).
  async recordGatewayUsage(orgId: string, userEmail: string | null, rec: any, userId: string | null = null, teamId: string | null = null): Promise<void> {
    const int = (v: any) => { const n = Math.trunc(Number(v)); return Number.isFinite(n) && n > 0 ? n : 0; };
    const money = (v: any) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Number(n.toFixed(6)) : 0; };
    const dedupeKey = rec?.dedupe_key ? String(rec.dedupe_key).slice(0, 200) : null;
    try {
      await this.events.create({
        id: generateId(), orgId, ts: new Date(), dedupeKey,
        provider: String(rec?.providerType || "anthropic").slice(0, 40),
        source: "gateway",
        userId: userId || null,
        teamId: teamId || null, // denormalized cost-center dimension → powers team-scoped budgets/rollups
        userEmail: userEmail || null,
        model: rec?.model ? String(rec.model).slice(0, 200) : null,
        inputTokens: int(rec?.input_tokens), outputTokens: int(rec?.output_tokens),
        cacheReadTokens: int(rec?.cache_read_tokens), cacheWriteTokens: int(rec?.cache_write_tokens),
        costUsd: money(rec?.cost_usd), savedUsd: money(rec?.saved_usd), channel: String(rec?.channel || "cli").slice(0, 20),
        meta: {
          providerName: rec?.provider || null, latencyMs: int(rec?.latency_ms), costMatched: rec?.cost_matched !== false,
          outcome: String(rec?.outcome || "ok").slice(0, 20), status: int(rec?.status), attempts: int(rec?.attempts) || 1,
          baselineModel: rec?.baseline_model ? String(rec.baseline_model).slice(0, 200) : null,
          error: rec?.error ? String(rec.error).slice(0, 300) : null,
          // #24 — content-governance summary for this LLM call (injection/DLP counts on prompt + response,
          // whether it was blocked/redacted): turns the metered call into a governed, auditable trajectory.
          governance: rec?.governance && typeof rec.governance === "object" ? {
            promptInjection: int(rec.governance.promptInjection), outputInjection: int(rec.governance.outputInjection),
            promptSecrets: int(rec.governance.promptSecrets), outputSecrets: int(rec.governance.outputSecrets),
            promptPii: int(rec.governance.promptPii), outputPii: int(rec.governance.outputPii),
            blocked: !!rec.governance.blocked, redactedPrompt: !!rec.governance.redactedPrompt,
          } : null,
        },
      } as any);
    } catch (e: any) {
      // Idempotent: the gateway spool may re-send a record after a transient failure. The partial
      // unique index on (org_id, dedupe_key) rejects the duplicate — swallow it so retries are safe.
      if (dedupeKey && (e?.name === "SequelizeUniqueConstraintError" || e?.original?.code === "23505" || /unique/i.test(String(e?.message)))) return;
      throw e;
    }
  }

  // Spend (USD) this calendar month for the org, for one user within it, and — when `teamId` is given —
  // for that whole team (by the denormalized team_id on gateway rows). Powers the org→team→user budgets.
  async spend(orgId: string, userEmail: string | null, teamId: string | null = null): Promise<{ orgUsd: number; userUsd: number; teamUsd: number; since: Date }> {
    const now = new Date();
    const since = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    // Budget-authoritative sources only — never self-reported OTLP (forgeable → DoS / double-count).
    const rows = await this.events.findAll({ where: { orgId, ts: { [Op.gte]: since }, source: { [Op.in]: AUTHORITATIVE_COST_SOURCES } }, attributes: ["userEmail", "teamId", "costUsd"] });
    let orgUsd = 0, userUsd = 0, teamUsd = 0;
    for (const r of rows) {
      const c = Number(r.costUsd || 0);
      orgUsd += c;
      if (userEmail && r.userEmail === userEmail) userUsd += c;
      if (teamId && String((r as any).teamId) === String(teamId)) teamUsd += c;
    }
    return { orgUsd, userUsd, teamUsd, since };
  }

  // Pure budget decision. `blocked` only when over AND policy.onExceed !== "warn". Returned to the
  // gateway (via /v1/routing) so it can refuse a call before proxying, or just flag it (warn mode).
  // `scopeUsd` is the spend the top-level `monthlyUsdLimit` is measured against — org / team / user
  // spend depending on which level the effective budget resolved from (see `scope`); `perUser…` always
  // measures the calling user. Legacy fields `orgSpendUsd`/`orgLimitUsd` are kept (the org Budgets page
  // reads them; it only ever calls this at org scope) alongside the scope-neutral `scopeSpendUsd`/`…`.
  budgetVerdict(policy: any, scopeUsd: number, userUsd: number, scope: "org" | "team" | "user" = "org") {
    if (!policy?.enabled) return { enabled: false, blocked: false, over: false, scope };
    const scopeLimit = Number.isFinite(policy.monthlyUsdLimit) ? policy.monthlyUsdLimit : null;
    const userLimit = Number.isFinite(policy.perUserMonthlyUsdLimit) ? policy.perUserMonthlyUsdLimit : null;
    const scopeOver = scopeLimit != null && scopeUsd >= scopeLimit;
    const userOver = userLimit != null && userUsd >= userLimit;
    const over = scopeOver || userOver;
    const hardBlock = policy.onExceed !== "warn";
    const round2 = (n: number) => Math.round(n * 100) / 100;
    const word = scope === "team" ? "Team" : scope === "user" ? "Your" : "Org";
    const scopeReason = `${word} monthly LLM budget of $${scopeLimit} reached (spent ~$${round2(scopeUsd)}).`;
    return {
      enabled: true, over, blocked: over && hardBlock, onExceed: hardBlock ? "block" : "warn", scope,
      reason: over ? (scopeOver ? scopeReason : `Your monthly LLM budget of $${userLimit} reached (spent ~$${round2(userUsd)}).`) : null,
      scopeSpendUsd: round2(scopeUsd), scopeLimitUsd: scopeLimit,
      orgSpendUsd: round2(scopeUsd), orgLimitUsd: scopeLimit, userSpendUsd: round2(userUsd), userLimitUsd: userLimit,
    };
  }

  // Combine per-level budget verdicts into one. Budgets STACK — every configured level (org always,
  // plus any team/user override) is enforced, so the org ceiling can never be defeated by a looser
  // team/user cap; the TIGHTEST breach wins. Pass verdicts MOST-SPECIFIC FIRST (user, team, org) so a
  // breach reports at the most-specific level. `blocked`/`over` are true if ANY level is; a non-breach
  // result carries the most-specific enabled level's fields (for display).
  combineBudgets(verdicts: any[]) {
    const enabled = (verdicts || []).filter((v) => v && v.enabled);
    if (!enabled.length) return { enabled: false, blocked: false, over: false, scope: "org" as const };
    const primary = enabled.find((v) => v.blocked) || enabled.find((v) => v.over) || enabled[0];
    return {
      enabled: true,
      over: enabled.some((v) => v.over),
      blocked: enabled.some((v) => v.blocked),
      onExceed: primary.onExceed,
      scope: primary.scope,
      reason: primary.blocked || primary.over ? primary.reason : null,
      scopeSpendUsd: primary.scopeSpendUsd, scopeLimitUsd: primary.scopeLimitUsd,
      orgSpendUsd: primary.orgSpendUsd, orgLimitUsd: primary.orgLimitUsd, userSpendUsd: primary.userSpendUsd, userLimitUsd: primary.userLimitUsd,
    };
  }

  // Daily spend/token buckets over a window — SQL GROUP BY (not JS reduce), for trend charts.
  // Optionally scoped to one developer. `costUsd` sums include gateway rows + priced OTLP rows.
  async timeseries(orgId: string, days = 30, opts: { userEmail?: string | null; emails?: string[] | null } = {}) {
    const since = new Date(Date.now() - days * 86400000);
    const where: any = { orgId, ts: { [Op.gte]: since } };
    // Team scope ALWAYS wins: a per-employee drill-down is only honored if that employee is inside
    // the scoped team (else fall back to the whole team) — a team lead can't read outside their team.
    if (opts.emails) where.userEmail = opts.userEmail && opts.emails.includes(opts.userEmail) ? opts.userEmail : { [Op.in]: opts.emails };
    else if (opts.userEmail) where.userEmail = opts.userEmail; // admin (org-wide) drill-down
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

  // Aggregate Claude Code analytics over a window — optionally scoped to a set of developer emails
  // (team) and to a date range (before/after ROI). One row of SUMs + distinct-dev count.
  private async ccAgg(orgId: string, since: Date, until: Date | null, emails: string[] | null) {
    const where: any = { orgId, date: until ? { [Op.gte]: since, [Op.lt]: until } : { [Op.gte]: since } };
    if (emails) where.actorEmail = { [Op.in]: emails };
    const a: any = await this.ccDays.findOne({
      where,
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
    const n = (v: any) => Number(v) || 0;
    return { commits: n(a?.commits), pullRequests: n(a?.pullRequests), accepted: n(a?.accepted), rejected: n(a?.rejected), sessions: n(a?.sessions), tokens: n(a?.inputTokens) + n(a?.outputTokens), costUsd: n(a?.costUsd), developers: n(a?.developers) };
  }

  private deriveRatios(agg: any, days: number) {
    const div = (x: number, y: number) => (y > 0 ? Number((x / y).toFixed(2)) : null);
    const { commits, pullRequests: prs, accepted, rejected, sessions, tokens, costUsd, developers } = agg;
    return {
      days, hasData: commits + prs + sessions + costUsd > 0,
      developers, commits, pullRequests: prs, sessions, costUsd: Number(costUsd.toFixed(2)),
      acceptanceRate: accepted + rejected > 0 ? Math.round((accepted / (accepted + rejected)) * 100) : null,
      costPerPr: div(costUsd, prs), costPerCommit: div(costUsd, commits),
      tokensPerSession: sessions > 0 ? Math.round(tokens / sessions) : null,
      costPerActiveDev: div(costUsd, developers),
      prPerDev: div(prs, developers), commitPerDev: div(commits, developers),
    };
  }

  // Leading value/ROI indicators (org- or team-level, directional — NOT a performance score).
  async valueIndicators(orgId: string, days = 30, emails: string[] | null = null) {
    return this.deriveRatios(await this.ccAgg(orgId, new Date(Date.now() - days * 86400000), null, emails), days);
  }

  // ROI triangulation (all directional): (1) efficiency ratios, (2) before/after an adoption date,
  // (3) heavy-vs-light adopter cohort. Non-adopters have no cc rows (no VCS integration), so the
  // cohort compares heavy vs light ADOPTERS, not users vs non-users. Suppressed below ROI_KMIN devs.
  async roi(orgId: string, days = 90, adoptionTs: number | null, emails: string[] | null = null) {
    const now = Date.now();
    const overall = await this.ccAgg(orgId, new Date(now - days * 86400000), null, emails);
    if (overall.developers > 0 && overall.developers < ROI_KMIN) return { days, suppressed: true, developers: overall.developers, kMin: ROI_KMIN };
    const ratios = this.deriveRatios(overall, days);
    let beforeAfter: any = null;
    if (adoptionTs) {
      const adopt = new Date(adoptionTs);
      // Compare EQUAL-length windows so raw PR/commit counts are comparable: the window is the
      // smaller of `days` and the time actually elapsed since adoption (can't have more "after").
      const w = Math.min(days * 86400000, now - adopt.getTime());
      if (w > 0) {
        const wd = Math.round(w / 86400000);
        const before = await this.ccAgg(orgId, new Date(adopt.getTime() - w), adopt, emails);
        const after = await this.ccAgg(orgId, adopt, new Date(adopt.getTime() + w), emails);
        beforeAfter = { adoptionDate: adopt.toISOString().slice(0, 10), windowDays: wd, before: this.deriveRatios(before, wd), after: this.deriveRatios(after, wd) };
      }
    }
    // Heavy vs light adopters: split active developers at the median of their session counts.
    const pdWhere: any = { orgId, date: { [Op.gte]: new Date(now - days * 86400000) }, actorEmail: { [Op.ne]: null } };
    if (emails) pdWhere.actorEmail = { [Op.in]: emails };
    const perDev: any[] = await this.ccDays.findAll({
      where: pdWhere,
      attributes: ["actorEmail", [fn("COALESCE", fn("SUM", col("num_sessions")), 0), "sessions"], [fn("COALESCE", fn("SUM", col("pull_requests")), 0), "prs"], [fn("COALESCE", fn("SUM", col("commits")), 0), "commits"]],
      group: ["actorEmail"], raw: true,
    });
    let cohort: any = null;
    if (perDev.length >= ROI_KMIN) {
      const sorted = perDev.map((d) => ({ sessions: Number(d.sessions) || 0, prs: Number(d.prs) || 0, commits: Number(d.commits) || 0 })).sort((a, b) => b.sessions - a.sessions);
      const mid = Math.floor(sorted.length / 2) || 1;
      const heavy = sorted.slice(0, mid), light = sorted.slice(mid);
      const avg = (arr: any[], k: string) => (arr.length ? Number((arr.reduce((s, x) => s + x[k], 0) / arr.length).toFixed(2)) : 0);
      cohort = {
        heavy: { developers: heavy.length, prPerDev: avg(heavy, "prs"), commitPerDev: avg(heavy, "commits"), sessionsPerDev: avg(heavy, "sessions") },
        light: { developers: light.length, prPerDev: avg(light, "prs"), commitPerDev: avg(light, "commits"), sessionsPerDev: avg(light, "sessions") },
      };
    }
    return { days, suppressed: false, ratios, beforeAfter, cohort };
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

  // Per-developer activity over the window, keyed by email: event count, spend, distinct ACTIVE DAYS
  // (calendar days with ≥1 usage row), and last-seen. Active days — not raw event count — is the honest
  // "how much are they actually using it" signal, since one busy session emits many token rows. Powers
  // seat right-sizing: idle (0 days) vs light (a handful of days) vs active.
  async usageByEmail(orgId: string, days = 30, emails: string[] | null = null) {
    const since = new Date(Date.now() - days * 86400000);
    const where: any = { orgId, ts: { [Op.gte]: since }, userEmail: { [Op.ne]: null } };
    if (emails) where.userEmail = { [Op.in]: emails };
    const dayBucket = fn("date_trunc", "day", col("ts"));
    const rows: any[] = await this.events.findAll({
      where,
      attributes: [
        "userEmail",
        [fn("COUNT", literal("*")), "events"],
        [fn("COALESCE", fn("SUM", col("cost_usd")), 0), "costUsd"],
        [fn("COALESCE", fn("SUM", col("input_tokens")), 0), "inputTokens"],
        [fn("COALESCE", fn("SUM", col("output_tokens")), 0), "outputTokens"],
        [fn("COALESCE", fn("SUM", col("cache_read_tokens")), 0), "cacheReadTokens"],
        [fn("COALESCE", fn("SUM", col("cache_write_tokens")), 0), "cacheWriteTokens"],
        [fn("COUNT", fn("DISTINCT", dayBucket)), "activeDays"],
        [fn("MAX", col("ts")), "lastSeen"],
      ],
      group: ["userEmail"], raw: true,
    });
    const map = new Map<string, { events: number; costUsd: number; activeDays: number; lastSeen: string | null; inputTokens: number; outputTokens: number; cacheTokens: number }>();
    for (const r of rows) {
      map.set(String(r.userEmail), {
        events: Number(r.events) || 0,
        costUsd: Number(Number(r.costUsd || 0).toFixed(6)),
        activeDays: Number(r.activeDays) || 0,
        lastSeen: r.lastSeen || null,
        inputTokens: Number(r.inputTokens) || 0,
        outputTokens: Number(r.outputTokens) || 0,
        cacheTokens: (Number(r.cacheReadTokens) || 0) + (Number(r.cacheWriteTokens) || 0),
      });
    }
    return map;
  }

  // Per-developer rollup ranked by spend — the "who's heavy / who's light" leaderboard.
  // Team-level default lives in the UI; this is the drill-down data. Grouped by user_email
  // (the key shared with the productivity analytics tables).
  async leaderboard(orgId: string, days = 30, limit = 100, emails: string[] | null = null) {
    const since = new Date(Date.now() - days * 86400000);
    const where: any = { orgId, ts: { [Op.gte]: since } };
    if (emails) where.userEmail = { [Op.in]: emails }; // team scope
    const rows: any[] = await this.events.findAll({
      where,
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

  // A single developer's OWN usage (self-view — transparency). Matches on the token-derived userId
  // and/or the user's email so both gateway and OTLP rows are covered.
  async selfUsage(orgId: string, userId: string | null, email: string | null, days = 30) {
    const empty = { summary: { events: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, byModel: {} as Record<string, number> }, timeseries: [] as any[] };
    const idOr: any[] = [];
    if (userId) idOr.push({ userId });
    if (email) idOr.push({ userEmail: email });
    if (!idOr.length) return empty;
    const since = new Date(Date.now() - days * 86400000);
    const where: any = { orgId, ts: { [Op.gte]: since }, [Op.or]: idOr };
    const rows = await this.events.findAll({ where });
    let inTok = 0, outTok = 0, cost = 0;
    const byModel: Record<string, number> = {};
    for (const r of rows) {
      inTok += r.inputTokens || 0; outTok += r.outputTokens || 0; cost += Number(r.costUsd || 0);
      const k = r.model || "unknown";
      byModel[k] = (byModel[k] || 0) + (r.inputTokens || 0) + (r.outputTokens || 0);
    }
    const dayBucket = fn("date_trunc", "day", col("ts"));
    const tsRows: any[] = await this.events.findAll({
      where,
      attributes: [[dayBucket, "day"], [fn("COALESCE", fn("SUM", col("cost_usd")), 0), "costUsd"], [fn("COALESCE", fn("SUM", col("input_tokens")), 0), "inputTokens"], [fn("COALESCE", fn("SUM", col("output_tokens")), 0), "outputTokens"], [fn("COUNT", literal("*")), "events"]],
      group: [dayBucket], order: [[dayBucket, "ASC"]], raw: true,
    });
    return {
      summary: { events: rows.length, inputTokens: inTok, outputTokens: outTok, costUsd: Number(cost.toFixed(4)), byModel },
      timeseries: tsRows.map((r) => ({ day: r.day, costUsd: Number(Number(r.costUsd || 0).toFixed(6)), inputTokens: Number(r.inputTokens) || 0, outputTokens: Number(r.outputTokens) || 0, events: Number(r.events) || 0 })),
    };
  }

  async summary(orgId: string, days = 30, emails: string[] | null = null) {
    const since = new Date(Date.now() - days * 86400000);
    const where: any = { orgId, ts: { [Op.gte]: since } };
    if (emails) where.userEmail = { [Op.in]: emails }; // team scope
    const rows = await this.events.findAll({ where });
    let inTok = 0, outTok = 0, cost = 0, saved = 0;
    const byModel: Record<string, number> = {};
    for (const r of rows) {
      inTok += r.inputTokens || 0;
      outTok += r.outputTokens || 0;
      cost += Number(r.costUsd || 0);
      saved += Number(r.savedUsd || 0);
      const k = r.model || "unknown";
      byModel[k] = (byModel[k] || 0) + (r.inputTokens || 0) + (r.outputTokens || 0);
    }
    return { events: rows.length, inputTokens: inTok, outputTokens: outTok, costUsd: Number(cost.toFixed(4)), savedUsd: Number(saved.toFixed(4)), byModel };
  }
}
