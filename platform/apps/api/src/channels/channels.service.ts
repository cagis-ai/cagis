import { Injectable } from "@nestjs/common";
import { InjectModel } from "@nestjs/sequelize";
import { Channel } from "../models";
import { generateId } from "../common/crypto";
import { randomBytes } from "node:crypto";

@Injectable()
export class ChannelsService {
  constructor(@InjectModel(Channel) private readonly channels: typeof Channel) {}

  // Never returns raw tokens — only whether they're set.
  private publicView(c: Channel) {
    const cfg = (c.config as any) || {};
    return {
      id: c.id,
      type: c.type,
      enabled: c.enabled,
      hasBotToken: !!cfg.bot_token,
      hasAppToken: !!cfg.app_token,
      hasSid: !!cfg.account_sid,
      hasAuthToken: !!cfg.auth_token,
      smsFrom: cfg.sms_from || null,
      whatsappFrom: cfg.whatsapp_from || null,
      hasAppId: !!cfg.app_id,
      hasAppPassword: !!cfg.app_password,
      webhookSecret: cfg.webhook_secret || null, // per-org URL secret for the public webhook (twilio/teams)
      createdAt: c.createdAt,
    };
  }

  async listByOrg(orgId: string) {
    const rows = await this.channels.findAll({ where: { orgId }, order: [["created_at", "ASC"]] });
    return rows.map((c) => this.publicView(c));
  }

  // Enabled channel TYPES for an org (no config/secrets) — safe for any org member (My Agent).
  async enabledTypesForOrg(orgId: string): Promise<string[]> {
    if (!orgId) return [];
    const rows = await this.channels.findAll({ where: { orgId, enabled: true } });
    return rows.map((c) => c.type);
  }

  async upsertSlack(orgId: string, data: { botToken?: string; appToken?: string; enabled?: boolean }) {
    const existing = await this.channels.findOne({ where: { orgId, type: "slack" } });
    const cfg: any = existing?.config ? { ...(existing.config as any) } : {};
    if (data.botToken !== undefined && data.botToken !== "") cfg.bot_token = data.botToken;
    if (data.appToken !== undefined && data.appToken !== "") cfg.app_token = data.appToken;
    if (existing) {
      await this.channels.update(
        { config: cfg, enabled: data.enabled ?? existing.enabled },
        { where: { id: existing.id } },
      );
      return existing.id;
    }
    const created = await this.channels.create({ id: generateId(), orgId, type: "slack", config: cfg, enabled: data.enabled ?? true, createdAt: new Date() } as any);
    return created.id;
  }

  async setEnabled(orgId: string, id: string, enabled: boolean) {
    await this.channels.update({ enabled }, { where: { id, orgId } });
  }

  async remove(orgId: string, id: string) {
    await this.channels.destroy({ where: { id, orgId } });
  }

  // Used by the delivery engine (returns raw config incl. tokens).
  findEnabledSlack(orgId: string) {
    return this.channels.findOne({ where: { orgId, type: "slack", enabled: true } });
  }

  // All enabled Slack channels across orgs — used to start delivery sockets.
  allEnabledSlack() {
    return this.channels.findAll({ where: { type: "slack", enabled: true } });
  }

  async upsertTelegram(orgId: string, data: { botToken?: string; enabled?: boolean }) {
    const existing = await this.channels.findOne({ where: { orgId, type: "telegram" } });
    const cfg: any = existing?.config ? { ...(existing.config as any) } : {};
    if (data.botToken !== undefined && data.botToken !== "") cfg.bot_token = data.botToken;
    if (existing) {
      await this.channels.update({ config: cfg, enabled: data.enabled ?? existing.enabled }, { where: { id: existing.id } });
      return existing.id;
    }
    const created = await this.channels.create({ id: generateId(), orgId, type: "telegram", config: cfg, enabled: data.enabled ?? true, createdAt: new Date() } as any);
    return created.id;
  }

  findEnabledTelegram(orgId: string) {
    return this.channels.findOne({ where: { orgId, type: "telegram", enabled: true } });
  }

  // All enabled Telegram channels across orgs — used to start delivery pollers.
  allEnabledTelegram() {
    return this.channels.findAll({ where: { type: "telegram", enabled: true } });
  }

  async upsertTwilio(orgId: string, data: { accountSid?: string; authToken?: string; smsFrom?: string; whatsappFrom?: string; enabled?: boolean }) {
    const existing = await this.channels.findOne({ where: { orgId, type: "twilio" } });
    const cfg: any = existing?.config ? { ...(existing.config as any) } : {};
    if (data.accountSid) cfg.account_sid = data.accountSid;
    if (data.authToken) cfg.auth_token = data.authToken;
    if (data.smsFrom !== undefined && data.smsFrom !== "") cfg.sms_from = data.smsFrom;
    if (data.whatsappFrom !== undefined && data.whatsappFrom !== "") cfg.whatsapp_from = data.whatsappFrom;
    if (!cfg.webhook_secret) cfg.webhook_secret = randomBytes(16).toString("hex");
    if (existing) {
      await this.channels.update({ config: cfg, enabled: data.enabled ?? existing.enabled }, { where: { id: existing.id } });
      return existing.id;
    }
    const created = await this.channels.create({ id: generateId(), orgId, type: "twilio", config: cfg, enabled: data.enabled ?? true, createdAt: new Date() } as any);
    return created.id;
  }

  findEnabledTwilio(orgId: string) {
    return this.channels.findOne({ where: { orgId, type: "twilio", enabled: true } });
  }

  // Resolve the Twilio channel that owns an inbound number (sms_from / whatsapp_from) — used to
  // pick the Auth Token for X-Twilio-Signature validation.
  async findTwilioByNumber(number: string) {
    const n = String(number || "").replace(/^whatsapp:/i, "");
    const rows = await this.channels.findAll({ where: { type: "twilio", enabled: true } });
    return rows.find((c) => [(c.config as any)?.sms_from, (c.config as any)?.whatsapp_from].some((f) => f && String(f).replace(/^whatsapp:/i, "") === n)) || null;
  }

  async upsertTeams(orgId: string, data: { appId?: string; appPassword?: string; enabled?: boolean }) {
    const existing = await this.channels.findOne({ where: { orgId, type: "teams" } });
    const cfg: any = existing?.config ? { ...(existing.config as any) } : {};
    if (data.appId) cfg.app_id = data.appId;
    if (data.appPassword) cfg.app_password = data.appPassword;
    if (!cfg.webhook_secret) cfg.webhook_secret = randomBytes(16).toString("hex");
    if (existing) {
      await this.channels.update({ config: cfg, enabled: data.enabled ?? existing.enabled }, { where: { id: existing.id } });
      return existing.id;
    }
    const created = await this.channels.create({ id: generateId(), orgId, type: "teams", config: cfg, enabled: data.enabled ?? true, createdAt: new Date() } as any);
    return created.id;
  }

  findEnabledTeams(orgId: string) {
    return this.channels.findOne({ where: { orgId, type: "teams", enabled: true } });
  }

  // Resolve which org's bot received an inbound Teams activity (by the bot's app id).
  async findTeamsByAppId(appId: string) {
    const rows = await this.channels.findAll({ where: { type: "teams", enabled: true } });
    return rows.find((c) => (c.config as any)?.app_id === appId) || null;
  }

  // Resolve any enabled channel by its per-org webhook secret (public-webhook auth).
  async findBySecret(secret: string) {
    if (!secret) return null;
    const rows = await this.channels.findAll({ where: { enabled: true } });
    return rows.find((c) => (c.config as any)?.webhook_secret === secret) || null;
  }
}
