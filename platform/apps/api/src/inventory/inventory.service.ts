import { Injectable } from "@nestjs/common";
import { InjectModel } from "@nestjs/sequelize";
import { Op } from "sequelize";
import { Device, Asset, User } from "../models";
import { generateId } from "../common/crypto";
import { SecurityService } from "../security/security.service";
import { scanMcpServer, worstMcpRisk, mcpDefHash, scrubMcpMeta } from "../security/mcp-threats";

// Inventory of AI assets (agents/skills/MCP/hooks/automations) reported per-machine by the
// CAGIS plugin. Org-scoped; upserts by (org, hostname) and (org, device, type, name).
@Injectable()
export class InventoryService {
  constructor(
    @InjectModel(Device) private readonly devices: typeof Device,
    @InjectModel(Asset) private readonly assets: typeof Asset,
    @InjectModel(User) private readonly users: typeof User,
    private readonly security: SecurityService,
  ) {}

  private readonly RISK_RANK: Record<string, number> = { high: 3, medium: 2, low: 1 };
  private higherRisk(a?: string | null, b?: string | null): string {
    return (this.RISK_RANK[a || ""] || 0) >= (this.RISK_RANK[b || ""] || 0) ? (a || "low") : (b as string);
  }

  // Lower-cased email → display name (username) for everyone in the org. Assets/devices store an
  // owner *email* (from the plugin); this lets the dashboard show a human name. Case-insensitive
  // because stored emails aren't normalized to lower-case. Org count is small — one query is fine.
  // Build userId → username AND lower-cased email → username for the whole org, in one query. Devices/
  // assets carry the authenticated USER ID (always set from the agent token) and, sometimes, an owner
  // EMAIL; we resolve a display name from the id first and fall back to the email. Org count is small.
  private async orgUserMaps(orgId: string): Promise<{ byId: Map<string, string | null>; byEmail: Map<string, string | null> }> {
    const rows = await this.users.findAll({ where: { orgId }, attributes: ["id", "username", "email"] });
    const byId = new Map<string, string | null>();
    const byEmail = new Map<string, string | null>();
    for (const r of rows) {
      if (r.id) byId.set(String(r.id), r.username || null);
      if (r.email) byEmail.set(String(r.email).trim().toLowerCase(), r.username || null);
    }
    return { byId, byEmail };
  }
  // Prefer the authenticated userId (the agent token's user — always present on rows the hook ingests);
  // fall back to the reported owner email. Null only when neither maps to a known org user.
  private displayName(maps: { byId: Map<string, string | null>; byEmail: Map<string, string | null> }, userId?: string | null, email?: string | null): string | null {
    return (userId && maps.byId.get(String(userId))) || (email && maps.byEmail.get(String(email).trim().toLowerCase())) || null;
  }

  private riskFor(type: string, meta: any): string {
    if (type === "mcp_server") {
      const url = String(meta?.url || "").toLowerCase();
      return url && !url.startsWith("https://") ? "medium" : "low"; // non-https transport
    }
    if (type === "agent" || type === "hook") return "medium"; // autonomous execution
    return "low";
  }

  async ingest(orgId: string, userId: string, body: any, reporter: string | null = null) {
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
      let risk = this.riskFor(a.type, a.meta);
      const existing = await this.assets.findOne({ where: { orgId, deviceId: device.id, type: a.type, name: a.name } });

      // MCP threat scan — only on FIRST sight, or when the launch definition CHANGED (rug-pull),
      // so a static config doesn't file a fresh finding (and webhook) on every session start.
      if (a.type === "mcp_server") {
        a.meta = scrubMcpMeta(a.meta); // defensive: never persist/scan raw creds embedded in url/command/args
        const prevSafe = existing ? scrubMcpMeta(existing.meta) : undefined;
        const isNew = !existing;
        // Compare SCRUBBED defs so a scrub-format change isn't mistaken for a rug-pull.
        const changed = existing && mcpDefHash(prevSafe) !== mcpDefHash(a.meta);
        if ((isNew || changed) && a.meta) {
          const findings = scanMcpServer(a.name, a.meta, changed ? prevSafe : undefined);
          if (findings.length) {
            risk = this.higherRisk(risk, worstMcpRisk(findings));
            // Fire-and-forget: persistence + webhook must not block or fail inventory ingest.
            this.security.record(orgId, "mcp", `mcp:${String(a.name).slice(0, 80)}`, reporter || d.userEmail || null, findings, a.name).catch(() => {});
          }
        }
        // Never downgrade a previously-elevated asset — applies to new/changed/unchanged alike.
        if (existing) risk = this.higherRisk(risk, existing.riskLevel);
      } else if (existing && a?.meta?.sha && existing.meta?.sha && a.meta.sha !== existing.meta.sha) {
        // Content-integrity drift for a file-backed asset (skill/agent): its SHA changed since we last
        // saw it — a silent redefinition / supply-chain tamper. (mcp_server drift is the def-hash above.)
        risk = this.higherRisk(risk, "medium");
        this.security.record(orgId, "integrity", `${a.type}:${String(a.name).slice(0, 80)}`, reporter || d.userEmail || null,
          [{ id: "asset.content_drift", category: "integrity", severity: "medium", meta: { type: a.type, before: existing.meta.sha, after: a.meta.sha } }], a.name).catch(() => {});
      }
      if (existing) risk = this.higherRisk(risk, existing.riskLevel); // preserve prior elevation for non-mcp assets too

      if (existing) {
        // Carry a prior integrity SHA forward if this report omits one (e.g. the file was momentarily
        // unreadable) — otherwise the baseline is lost and a later real change goes undetected.
        const mergedMeta = a.meta
          ? { ...a.meta, ...(a.meta.sha == null && (existing.meta as any)?.sha ? { sha: (existing.meta as any).sha } : {}) }
          : existing.meta;
        // removedAt: null — a sighting means it's present again (clears a prior staleness-removal). userId
        // backfills the reporting user so the sweep below can scope to just this user on a shared host.
        await this.assets.update({ lastSeenAt: now, riskLevel: risk, meta: mergedMeta, removedAt: null, userId }, { where: { id: existing.id } });
      } else {
        await this.assets.create({ id: generateId(), orgId, deviceId: device.id, userId, type: a.type, name: a.name, ownerEmail: d.userEmail || null, source: "plugin", riskLevel: risk, firstSeenAt: now, lastSeenAt: now, meta: a.meta || null, createdAt: now } as any);
      }
      count++;
    }

    // Refresh on disable/uninstall — STALENESS-based, not single-snapshot diffing. The inventory hook
    // re-scans and re-sights EVERY present asset on every session, so an asset whose last_seen has fallen
    // > STALE_MS behind this fresh device sighting simply hasn't appeared in recent snapshots → it was
    // uninstalled/disabled. Mark those removed (soft: history + risk survive; a re-sighting above clears
    // removed_at). Requiring SUSTAINED absence is what makes this safe where snapshot-diffing was not:
    //  • a single partial/failed category scan only misses an asset ONCE — it re-sights next session and
    //    never crosses the window, so a bad snapshot can never wrongly wipe inventory;
    //  • scoped to THIS reporting user (userId) so on a shared host (two users, one hostname → one device
    //    row) one user's session never sweeps the other's assets — no cross-owner false-removal, no flap.
    // Residual limit (accepted): if a SINGLE source for a type kept failing for the whole >3d window, that
    // user's still-installed assets from that source would go stale — the fundamental limit of last_seen
    // detection; it self-heals on the next clean re-sighting.
    const STALE_MS = 3 * 86400000; // unseen while the device kept reporting for > 3 days ⇒ removed/disabled
    const [removed] = await this.assets.update(
      { removedAt: now },
      { where: { orgId, deviceId: device.id, userId, removedAt: null as any, lastSeenAt: { [Op.lt]: new Date(now.getTime() - STALE_MS) } } },
    );
    return { deviceId: device.id, assets: count, removed: removed || 0 };
  }

  async listDevices(orgId: string) {
    const [rows, maps] = await Promise.all([
      this.devices.findAll({ where: { orgId }, order: [["last_seen_at", "DESC"]] }),
      this.orgUserMaps(orgId),
    ]);
    return rows.map((d) => ({ ...d.toJSON(), userName: this.displayName(maps, (d as any).userId, d.userEmail) }));
  }

  async listAssets(orgId: string, type?: string) {
    const where: any = { orgId };
    if (type) where.type = type;
    const [rows, maps] = await Promise.all([
      this.assets.findAll({ where, order: [["last_seen_at", "DESC"]], limit: 2000 }),
      this.orgUserMaps(orgId),
    ]);
    return rows.map((a) => ({ ...a.toJSON(), ownerName: this.displayName(maps, (a as any).userId, a.ownerEmail) }));
  }
}
