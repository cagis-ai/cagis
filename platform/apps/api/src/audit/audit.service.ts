import { Injectable } from "@nestjs/common";
import { InjectModel } from "@nestjs/sequelize";
import { AuditLog } from "../models";
import { generateId } from "../common/crypto";
import { Op } from "sequelize";

// Admin-action audit trail. record() is best-effort — a logging failure must NEVER break the
// mutation it describes. `detail` is redacted metadata (what changed), never secret values.
@Injectable()
export class AuditService {
  constructor(@InjectModel(AuditLog) private readonly logs: typeof AuditLog) {}

  async record(orgId: string, actor: { id?: string; username?: string } | null, action: string, resource?: string | null, detail?: any): Promise<void> {
    if (!orgId) return;
    try {
      await this.logs.create({
        id: generateId(),
        orgId,
        actorId: actor?.id || null,
        actorUsername: actor?.username || null,
        action: String(action).slice(0, 80),
        resource: resource ? String(resource).slice(0, 200) : null,
        detail: detail ?? null,
        ts: new Date(),
      } as any);
    } catch (e: any) {
      console.warn(`[audit] failed to record ${action}: ${e?.message || e}`);
    }
  }

  async list(orgId: string, opts: { page?: number; pageSize?: number; from?: string; to?: string; action?: string } = {}) {
    const page = Math.max(1, Number(opts.page) || 1);
    const pageSize = Math.min(200, Math.max(1, Number(opts.pageSize) || 50));
    const where: any = { orgId };
    const ts: any = {};
    if (opts.from) ts[Op.gte] = new Date(opts.from);
    if (opts.to) ts[Op.lte] = new Date(opts.to);
    if (Object.keys(ts).length) where.ts = ts;
    if (opts.action) where.action = opts.action;
    const { rows, count } = await this.logs.findAndCountAll({ where, order: [["ts", "DESC"]], limit: pageSize, offset: (page - 1) * pageSize });
    return {
      rows: rows.map((r) => ({ id: r.id, ts: r.ts, actor: r.actorUsername, action: r.action, resource: r.resource, detail: r.detail })),
      total: count,
      page,
      pageSize,
    };
  }
}
