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
