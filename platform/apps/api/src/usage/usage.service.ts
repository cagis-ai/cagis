import { Injectable } from "@nestjs/common";
import { InjectModel } from "@nestjs/sequelize";
import { UsageEvent } from "../models";
import { generateId } from "../common/crypto";
import { Op } from "sequelize";

// Usage/cost tracking. Scaffold ingests Claude Code OTLP token metrics; provider admin-API
// pollers (Anthropic/OpenAI/Cursor/GitHub) for org-wide spend come later.
@Injectable()
export class UsageService {
  constructor(@InjectModel(UsageEvent) private readonly events: typeof UsageEvent) {}

  // Minimal, tolerant OTLP/HTTP metrics parse → UsageEvent rows (claude_code.token.usage).
  async ingestOtlp(orgId: string, fallbackEmail: string | null, body: any): Promise<number> {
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
            rows.push({
              id: generateId(), orgId, ts: now, provider: "claude_code", source: "otel",
              userEmail: attrs["user.email"] || attrs["user_email"] || fallbackEmail || null,
              model: attrs.model || null,
              inputTokens: type === "input" ? val : 0,
              outputTokens: type === "output" ? val : 0,
              cacheReadTokens: type === "cacheRead" ? val : 0,
              cacheWriteTokens: type === "cacheCreation" ? val : 0,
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
  async recordGatewayUsage(orgId: string, userEmail: string | null, rec: any): Promise<void> {
    const int = (v: any) => { const n = Math.trunc(Number(v)); return Number.isFinite(n) && n > 0 ? n : 0; };
    const money = (v: any) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Number(n.toFixed(6)) : 0; };
    const dedupeKey = rec?.dedupe_key ? String(rec.dedupe_key).slice(0, 200) : null;
    try {
      await this.events.create({
        id: generateId(), orgId, ts: new Date(), dedupeKey,
        provider: String(rec?.providerType || "anthropic").slice(0, 40),
        source: "gateway",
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
    const rows = await this.events.findAll({ where: { orgId, ts: { [Op.gte]: since } }, attributes: ["userEmail", "costUsd"] });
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
