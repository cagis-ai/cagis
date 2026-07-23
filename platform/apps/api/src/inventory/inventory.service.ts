import { Injectable } from "@nestjs/common";
import { InjectModel } from "@nestjs/sequelize";
import { Device, Asset, User } from "../models";
import { generateId } from "../common/crypto";

// Inventory of AI assets (agents/skills/MCP/hooks/automations) reported per-machine by the
// Reins plugin. Org-scoped; upserts by (org, hostname) and (org, device, type, name).
@Injectable()
export class InventoryService {
  constructor(
    @InjectModel(Device) private readonly devices: typeof Device,
    @InjectModel(Asset) private readonly assets: typeof Asset,
    @InjectModel(User) private readonly users: typeof User,
  ) {}

  // Lower-cased email → display name (username) for everyone in the org. Assets/devices store an
  // owner *email* (from the plugin); this lets the dashboard show a human name. Case-insensitive
  // because stored emails aren't normalized to lower-case. Org count is small — one query is fine.
  private async orgNameByEmail(orgId: string): Promise<Map<string, string | null>> {
    const rows = await this.users.findAll({ where: { orgId }, attributes: ["username", "email"] });
    const m = new Map<string, string | null>();
    for (const r of rows) if (r.email) m.set(String(r.email).trim().toLowerCase(), r.username || null);
    return m;
  }
  private nameFor(map: Map<string, string | null>, email?: string | null): string | null {
    return (email && map.get(String(email).trim().toLowerCase())) || null;
  }

  private riskFor(type: string, meta: any): string {
    if (type === "mcp_server") {
      const url = String(meta?.url || "").toLowerCase();
      return url && !url.startsWith("https://") ? "medium" : "low"; // non-https transport
    }
    if (type === "agent" || type === "hook") return "medium"; // autonomous execution
    return "low";
  }

  async ingest(orgId: string, userId: string, body: any) {
    const d = body?.device || {};
    const hostname = String(d.hostname || "unknown");
    const now = new Date();
    let device = await this.devices.findOne({ where: { orgId, hostname } });
    if (device) {
      await this.devices.update(
        { os: d.os ?? device.os, osVersion: d.osVersion ?? device.osVersion, userId, userEmail: d.userEmail ?? device.userEmail, lastSeenAt: now },
        { where: { id: device.id } },
      );
    } else {
      device = await this.devices.create({ id: generateId(), orgId, hostname, os: d.os || null, osVersion: d.osVersion || null, userId, userEmail: d.userEmail || null, lastSeenAt: now, createdAt: now } as any);
    }
    let count = 0;
    for (const a of Array.isArray(body?.assets) ? body.assets : []) {
      if (!a?.type || !a?.name) continue;
      const risk = this.riskFor(a.type, a.meta);
      const existing = await this.assets.findOne({ where: { orgId, deviceId: device.id, type: a.type, name: a.name } });
      if (existing) {
        await this.assets.update({ lastSeenAt: now, riskLevel: risk, meta: a.meta ?? existing.meta }, { where: { id: existing.id } });
      } else {
        await this.assets.create({ id: generateId(), orgId, deviceId: device.id, type: a.type, name: a.name, ownerEmail: d.userEmail || null, source: "plugin", riskLevel: risk, firstSeenAt: now, lastSeenAt: now, meta: a.meta || null, createdAt: now } as any);
      }
      count++;
    }
    return { deviceId: device.id, assets: count };
  }

  async listDevices(orgId: string) {
    const [rows, nameByEmail] = await Promise.all([
      this.devices.findAll({ where: { orgId }, order: [["last_seen_at", "DESC"]] }),
      this.orgNameByEmail(orgId),
    ]);
    return rows.map((d) => ({ ...d.toJSON(), userName: this.nameFor(nameByEmail, d.userEmail) }));
  }

  async listAssets(orgId: string, type?: string) {
    const where: any = { orgId };
    if (type) where.type = type;
    const [rows, nameByEmail] = await Promise.all([
      this.assets.findAll({ where, order: [["last_seen_at", "DESC"]], limit: 2000 }),
      this.orgNameByEmail(orgId),
    ]);
    return rows.map((a) => ({ ...a.toJSON(), ownerName: this.nameFor(nameByEmail, a.ownerEmail) }));
  }
}
