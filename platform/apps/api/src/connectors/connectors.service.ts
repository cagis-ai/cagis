import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import { InjectModel } from "@nestjs/sequelize";
import { Connector, UsageEvent } from "../models";
import { generateId, encryptSecret, decryptSecret } from "../common/crypto";
import { syncAnthropic, syncWindow } from "./anthropic.poller";
import { Op } from "sequelize";

// Provider connectors that sync cost/usage from vendor admin APIs. Credentials are encrypted
// at rest (configEncrypted). v1: Anthropic (Claude) admin API.
const TYPES: Record<string, { provider: string; label: string }> = {
  anthropic_admin: { provider: "anthropic", label: "Claude (Anthropic Admin API)" },
};

@Injectable()
export class ConnectorsService {
  constructor(
    @InjectModel(Connector) private readonly connectors: typeof Connector,
    @InjectModel(UsageEvent) private readonly events: typeof UsageEvent,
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

  // Pull usage+cost from the provider and replace this provider's admin_api events in the window.
  async sync(orgId: string, id: string) {
    const c = await this.connectors.findOne({ where: { id, orgId } });
    if (!c) throw new NotFoundException();
    const provider = TYPES[c.type]?.provider || c.type;
    let cfg: any = {};
    try { cfg = JSON.parse(decryptSecret(c.configEncrypted)); } catch { throw new BadRequestException("connector config unreadable"); }
    await this.connectors.update({ status: "syncing", lastError: null }, { where: { id } });
    const { start, end } = syncWindow(c.lastSyncAt || null);
    try {
      const rows = c.type === "anthropic_admin" ? await syncAnthropic(cfg.apiKey, cfg.baseUrl, start) : [];
      // Replace this provider's admin_api events from `start` onward, then insert fresh rows.
      await this.events.destroy({ where: { orgId, provider, source: "admin_api", ts: { [Op.gte]: start } } });
      if (rows.length) {
        await this.events.bulkCreate(rows.map((r) => ({ id: generateId(), orgId, ...r })) as any);
      }
      await this.connectors.update({ status: "active", lastSyncAt: end, lastError: null }, { where: { id } });
      return { events: rows.length, window: { from: start, to: end } };
    } catch (e: any) {
      await this.connectors.update({ status: "error", lastError: String(e?.message || e).slice(0, 300) }, { where: { id } });
      throw new BadRequestException(`Sync failed: ${String(e?.message || e).slice(0, 200)}`);
    }
  }
}
