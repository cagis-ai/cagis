import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import { InjectModel } from "@nestjs/sequelize";
import { Connector, UsageEvent, ComplianceEvent, Org, User } from "../models";
import { generateId, encryptSecret, decryptSecret } from "../common/crypto";
import { syncAnthropic, syncWindow } from "./anthropic.poller";
import { complianceWindow, resolveOrgMembers, fetchActivities, mapActivity } from "./compliance.poller";
import { effectiveCaps } from "../users/users.service";
import { Op } from "sequelize";

// Provider connectors. Credentials encrypted at rest (configEncrypted).
//  - anthropic_admin: cost/usage from the Anthropic Usage & Cost Admin API.
//  - compliance_anthropic: hosted-surface ACTIVITY (claude.ai/Chat) from the Compliance API,
//    fetched ONLY for employees with `hosted_visibility` enabled (server-side actor allow-list).
const TYPES: Record<string, { provider: string; label: string }> = {
  anthropic_admin: { provider: "anthropic", label: "Claude (Anthropic Admin API)" },
  compliance_anthropic: { provider: "anthropic", label: "Claude activity (Compliance API)" },
};

@Injectable()
export class ConnectorsService {
  constructor(
    @InjectModel(Connector) private readonly connectors: typeof Connector,
    @InjectModel(UsageEvent) private readonly events: typeof UsageEvent,
    @InjectModel(ComplianceEvent) private readonly compliance: typeof ComplianceEvent,
    @InjectModel(Org) private readonly orgs: typeof Org,
    @InjectModel(User) private readonly users: typeof User,
  ) {}

  private view(c: Connector) {
    return { id: c.id, type: c.type, name: c.name, status: c.status || "configured", lastSyncAt: c.lastSyncAt || null, lastError: c.lastError || null, provider: TYPES[c.type]?.provider || c.type };
  }

  async list(orgId: string) {
    const rows = await this.connectors.findAll({ where: { orgId }, order: [["createdAt", "ASC"]] });
    return rows.map((c) => this.view(c));
  }

  async create(orgId: string, body: any) {
    const type = String(body?.type || "anthropic_admin");
    if (!TYPES[type]) throw new BadRequestException("unsupported connector type");
    const apiKey = String(body?.apiKey || "").trim();
    if (!apiKey) throw new BadRequestException("apiKey required");
    const c = await this.connectors.create({
      id: generateId(), orgId, type, name: String(body?.name || TYPES[type].label),
      configEncrypted: encryptSecret(JSON.stringify({ apiKey, baseUrl: body?.baseUrl || undefined })),
      status: "configured", createdAt: new Date(),
    } as any);
    return this.view(c);
  }

  async remove(orgId: string, id: string) {
    const c = await this.connectors.findOne({ where: { id, orgId } });
    if (!c) throw new NotFoundException();
    await this.connectors.destroy({ where: { id, orgId } });
  }

  // Manual sync. Dispatches by connector type. Always fail-closed on error (status=error, no
  // partial guarantee broken — the compliance path refuses to store anything without a valid
  // enabled-employee allow-list).
  async sync(orgId: string, id: string) {
    const c = await this.connectors.findOne({ where: { id, orgId } });
    if (!c) throw new NotFoundException();
    let cfg: any = {};
    try { cfg = JSON.parse(decryptSecret(c.configEncrypted)); } catch { throw new BadRequestException("connector config unreadable"); }
    await this.connectors.update({ status: "syncing", lastError: null }, { where: { id } });
    try {
      const result = c.type === "compliance_anthropic"
        ? await this.syncCompliance(orgId, c, cfg)
        : await this.syncUsage(orgId, c, cfg);
      await this.connectors.update({ status: "active", lastSyncAt: result.end, lastError: null }, { where: { id } });
      return result.summary;
    } catch (e: any) {
      await this.connectors.update({ status: "error", lastError: String(e?.message || e).slice(0, 300) }, { where: { id } });
      throw new BadRequestException(`Sync failed: ${String(e?.message || e).slice(0, 200)}`);
    }
  }

  // Usage/cost path (replace this provider's admin_api events in the window, then insert fresh).
  private async syncUsage(orgId: string, c: Connector, cfg: any) {
    const provider = TYPES[c.type]?.provider || c.type;
    const { start, end } = syncWindow(c.lastSyncAt || null);
    const rows = c.type === "anthropic_admin" ? await syncAnthropic(cfg.apiKey, cfg.baseUrl, start) : [];
    await this.events.destroy({ where: { orgId, provider, source: "admin_api", ts: { [Op.gte]: start } } });
    if (rows.length) await this.events.bulkCreate(rows.map((r) => ({ id: generateId(), orgId, ...r })) as any);
    return { end, summary: { events: rows.length, window: { from: start, to: end } } };
  }

  // Set of THIS org's employee emails (lowercased) whose effective hosted_visibility is ON
  // (org AND user). Empty if org-level disabled.
  private async enabledEmployeeEmails(orgId: string): Promise<string[]> {
    const org = await this.orgs.findByPk(orgId);
    if (!effectiveCaps(org?.capabilities).hosted_visibility) return []; // org-level off → nobody
    const users = await this.users.findAll({ where: { orgId } });
    return users
      .filter((u) => u.email && effectiveCaps(u.capabilities).hosted_visibility)
      .map((u) => String(u.email).toLowerCase());
  }

  // Compliance/activity path. Fetches ONLY enabled employees' events via the server-side
  // actor_ids[] allow-list — disabled employees' data is never requested. Fail-closed throughout.
  private async syncCompliance(orgId: string, c: Connector, cfg: any) {
    const { start, end } = complianceWindow(c.lastSyncAt || null);

    // 1) Who is allowed? (enabled employees, by email)
    const enabledEmails = await this.enabledEmployeeEmails(orgId);
    if (!enabledEmails.length) throw new Error("No employees have Hosted visibility enabled (org- or user-level), so nothing is fetched.");

    // 2) Resolve email → Anthropic user_id (org member directory) and build the allow-list.
    const members = await resolveOrgMembers(cfg.apiKey, cfg.baseUrl);
    const allowIds = enabledEmails.map((e) => members[e]).filter(Boolean) as string[];
    if (!allowIds.length) throw new Error("Could not resolve any enabled employee to an Anthropic user (check employee emails match their Claude accounts).");
    const allow = new Set(allowIds);

    // 3) Fetch ONLY those actors' events, then map + belt-and-suspenders filter before storing.
    const raw = await fetchActivities(cfg.apiKey, cfg.baseUrl, { actorIds: allowIds, sinceISO: start.toISOString() });
    const rows = raw
      .map(mapActivity)
      .filter((r) => r.externalId && r.actorUserId && allow.has(r.actorUserId)); // never store a non-allowed actor

    // 4) Idempotent upsert (unique on org_id, external_id).
    if (rows.length) {
      await this.compliance.bulkCreate(
        rows.map((r) => ({ id: generateId(), orgId, provider: "anthropic", createdAt: new Date(), ...r })) as any,
        { ignoreDuplicates: true },
      );
    }
    return { end, summary: { events: rows.length, fetched: raw.length, employees: allowIds.length, window: { from: start, to: end } } };
  }

  // Paginated + filtered hosted-activity view (org-admin). Only stored (= enabled-employee) events.
  async listEvents(orgId: string, opts: { page?: number; pageSize?: number; from?: string; to?: string; employee?: string; action?: string } = {}) {
    const page = Math.max(1, Number(opts.page) || 1);
    const pageSize = Math.min(200, Math.max(1, Number(opts.pageSize) || 25));
    const where: any = { orgId };
    const ts: any = {};
    if (opts.from) ts[Op.gte] = new Date(opts.from);
    if (opts.to) ts[Op.lte] = new Date(opts.to);
    if (Object.keys(ts).length) where.ts = ts;
    if (opts.employee) where.actorEmail = opts.employee;
    if (opts.action) where.action = opts.action;
    const { rows, count } = await this.compliance.findAndCountAll({
      where, order: [["ts", "DESC"]], limit: pageSize, offset: (page - 1) * pageSize,
      attributes: { exclude: ["raw"] },
    });
    const distinct = async (attr: string) =>
      (await this.compliance.findAll({ where: { orgId }, attributes: [attr], group: [attr], raw: true })).map((r: any) => r[attr]).filter((v) => v != null).sort();
    return { rows, total: count, page, pageSize, facets: { employees: await distinct("actorEmail"), actions: await distinct("action") } };
  }
}
