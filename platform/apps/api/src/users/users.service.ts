import { BadRequestException, ConflictException, Injectable } from "@nestjs/common";
import { InjectModel } from "@nestjs/sequelize";
import { User } from "../models";
import { hashPassword, generateAgentToken, hashToken, generateId } from "../common/crypto";

// Per-user capability toggles. Absent/true = enabled; only an explicit `false` disables.
export const CAPABILITIES = ["gate", "dlp", "audit", "ask", "inventory"];
export function effectiveCaps(stored: any): Record<string, boolean> {
  return Object.fromEntries(CAPABILITIES.map((c) => [c, stored?.[c] !== false]));
}

@Injectable()
export class UsersService {
  constructor(@InjectModel(User) private readonly users: typeof User) {}

  private publicView(u: User) {
    return {
      id: u.id,
      username: u.username,
      email: u.email || null,
      role: u.role,
      slackUserId: u.slackUserId || null,
      telegramChatId: u.telegramChatId || null,
      phone: u.phone || null,
      hasTeams: !!u.teamsRef,
      hasToken: !!u.apiTokenHash,
      capabilities: effectiveCaps(u.capabilities),
      createdAt: u.createdAt,
    };
  }

  async getCapabilities(id: string): Promise<Record<string, boolean>> {
    const u = await this.users.findByPk(id);
    return effectiveCaps(u?.capabilities);
  }

  async setCapability(id: string, capability: string, enabled: boolean) {
    if (!CAPABILITIES.includes(capability)) throw new BadRequestException("unknown capability");
    const u = await this.users.findByPk(id);
    const caps = { ...((u?.capabilities as any) || {}) };
    if (enabled) delete caps[capability]; // enabled = default → drop the override
    else caps[capability] = false;
    await this.users.update({ capabilities: caps }, { where: { id } });
    return effectiveCaps(caps);
  }

  async listByOrg(orgId: string) {
    const rows = await this.users.findAll({ where: { orgId }, order: [["created_at", "ASC"]] });
    return rows.filter((u) => u.role !== "super_admin").map((u) => this.publicView(u));
  }

  findById(id: string) {
    return this.users.findByPk(id);
  }

  findByTokenHash(hash: string) {
    return this.users.findOne({ where: { apiTokenHash: hash } });
  }

  async create(orgId: string, data: { username: string; password: string; email?: string; role: string }) {
    const existing = await this.users.findOne({ where: { username: data.username.trim() } });
    if (existing) throw new ConflictException("Username already taken");
    const u = await this.users.create({
      id: generateId(),
      username: data.username.trim(),
      email: data.email || null,
      passwordHash: hashPassword(data.password),
      role: data.role,
      orgId,
      createdAt: new Date(),
    } as any);
    return this.publicView(u);
  }

  async updateRole(id: string, role: string) {
    await this.users.update({ role }, { where: { id } });
    return this.publicView((await this.users.findByPk(id)) as User);
  }

  async remove(id: string) {
    await this.users.destroy({ where: { id } });
  }

  async rotateToken(id: string) {
    const token = generateAgentToken();
    await this.users.update({ apiTokenHash: hashToken(token) }, { where: { id } });
    return token; // raw token — shown to the user exactly once
  }

  async setSlack(id: string, slackUserId: string | null) {
    await this.users.update({ slackUserId }, { where: { id } });
  }

  async setTelegram(id: string, telegramChatId: string | null) {
    await this.users.update({ telegramChatId }, { where: { id } });
  }

  async setPhone(id: string, phone: string | null) {
    await this.users.update({ phone }, { where: { id } });
  }

  async setTeamsLinkCode(id: string, code: string | null) {
    await this.users.update({ teamsLinkCode: code }, { where: { id } });
  }

  async setTeamsRef(id: string, ref: any) {
    await this.users.update({ teamsRef: ref, teamsLinkCode: null }, { where: { id } });
  }

  findByTeamsLinkCode(code: string) {
    return this.users.findOne({ where: { teamsLinkCode: code } });
  }

  async setPassword(id: string, newPassword: string) {
    await this.users.update({ passwordHash: hashPassword(newPassword) }, { where: { id } });
  }
}
