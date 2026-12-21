import { Injectable } from "@nestjs/common";
import { InjectModel } from "@nestjs/sequelize";
import { Op } from "sequelize";
import { SecurityFinding } from "../models";
import { generateId } from "../common/crypto";
import { WebhooksService } from "../webhooks/webhooks.service";

export type Finding = { id: string; category?: string; severity: string; count?: number; meta?: any };

const SEVERITY_RANK: Record<string, number> = { critical: 4, high: 3, medium: 2, low: 1 };
// Which client-webhook event each finding kind maps to.
const EVENT_BY_KIND: Record<string, "injection.detected" | "mcp.threat_detected"> = {
  injection: "injection.detected",
  mcp: "mcp.threat_detected",
};

// Records prompt-injection detections (from the prompt/output hooks) and MCP threat findings
// (computed on inventory ingest), and fans each out to any subscribed client webhook. Metadata only:
// `subject` is a non-sensitive label (server/tool name) — the matched prompt/output text never
// reaches here (the hooks send rule ids + severities + counts, never the value).
@Injectable()
export class SecurityService {
  constructor(
    @InjectModel(SecurityFinding) private readonly findings: typeof SecurityFinding,
    private readonly webhooks: WebhooksService,
  ) {}

  private worst(findings: Finding[]): string {
    let best = "low", rank = 0;
    for (const f of findings) { const r = SEVERITY_RANK[f.severity] || 0; if (r > rank) { rank = r; best = f.severity; } }
    return best;
  }

  // Persist one row per finding + emit ONE webhook summarizing them. Never throws (callers are on a
  // fire-and-forget path); a failed webhook can't lose the persisted rows and vice-versa.
  // `agent` is the reporting agent id, already normalised by the caller (common/agent-source) — attribution
  // only. Null for findings the server derives itself (MCP threats / integrity drift on inventory ingest).
  async record(orgId: string, kind: string, surface: string, userEmail: string | null, findings: Finding[], subject: string | null = null, agent: string | null = null): Promise<number> {
    if (!orgId || !Array.isArray(findings) || !findings.length) return 0;
    const now = new Date();
    const rows = findings.map((f) => ({
      id: generateId(), orgId, ts: now, kind, surface: String(surface || "").slice(0, 200),
      ruleId: String(f.id || "").slice(0, 120), category: String(f.category || kind).slice(0, 40),
      severity: ["low", "medium", "high", "critical"].includes(f.severity) ? f.severity : "medium",
      count: Number(f.count) || 1, userEmail: userEmail || null,
      subject: subject ? String(subject).slice(0, 200) : null, meta: f.meta ?? null, agent: agent || null,
    }));
    try { await this.findings.bulkCreate(rows as any); } catch { /* best-effort */ }
    const event = EVENT_BY_KIND[kind];
    if (event) {
      this.webhooks.deliver(orgId, event, {
        surface, kind, severity: this.worst(findings),
        findings: findings.map((f) => ({ rule: f.id, severity: f.severity, count: Number(f.count) || 1 })),
        subject: subject || null, user: userEmail || null, ...(agent ? { agent } : {}),
      }).catch(() => {});
    }
    return rows.length;
  }

  // Paginated + filtered findings for the dashboard, with distinct facet values for the dropdowns.
  async list(orgId: string, opts: { page?: number; pageSize?: number; kind?: string; severity?: string; surface?: string; employee?: string; from?: string; to?: string } = {}) {
    const page = Math.max(1, Number(opts.page) || 1);
    const pageSize = Math.min(200, Math.max(1, Number(opts.pageSize) || 25));
    const where: any = { orgId };
    if (opts.kind) where.kind = opts.kind;
    if (opts.severity) where.severity = opts.severity;
    if (opts.surface) where.surface = opts.surface;
    if (opts.employee) where.userEmail = opts.employee;
    const ts: any = {};
    if (opts.from) ts[Op.gte] = new Date(opts.from);
    if (opts.to) ts[Op.lte] = new Date(opts.to);
    if (Object.keys(ts).length) where.ts = ts;
    const { rows, count } = await this.findings.findAndCountAll({ where, order: [["ts", "DESC"]], limit: pageSize, offset: (page - 1) * pageSize });
    const distinct = async (attr: string) =>
      (await this.findings.findAll({ where: { orgId }, attributes: [attr], group: [attr], raw: true })).map((r: any) => r[attr]).filter((v) => v != null).sort();
    // 7-day severity rollup for the summary tiles.
    const since = new Date(Date.now() - 7 * 86400000);
    const recent = await this.findings.findAll({ where: { orgId, ts: { [Op.gte]: since } }, attributes: ["kind", "severity"], raw: true });
    const summary = { injection: 0, mcp: 0, high: 0 };
    for (const r of recent as any[]) {
      if (r.kind === "injection") summary.injection++; else if (r.kind === "mcp") summary.mcp++;
      if (r.severity === "high" || r.severity === "critical") summary.high++;
    }
    return {
      rows: rows.map((r: any) => r.toJSON()), total: count, page, pageSize, summary7d: summary,
      facets: { kinds: await distinct("kind"), severities: await distinct("severity"), surfaces: await distinct("surface"), employees: await distinct("userEmail") },
    };
  }
}
