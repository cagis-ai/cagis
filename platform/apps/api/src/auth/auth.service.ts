import { Injectable } from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";
import { InjectModel } from "@nestjs/sequelize";
import { scryptSync, timingSafeEqual } from "node:crypto";
import { User, Org, Team } from "../models";

@Injectable()
export class AuthService {
  constructor(
    @InjectModel(User) private readonly users: typeof User,
    @InjectModel(Org) private readonly orgs: typeof Org,
    @InjectModel(Team) private readonly teams: typeof Team,
    private readonly jwt: JwtService,
  ) {}

  // Verifies the "scrypt$salt$hash" format written by the lean version — existing logins keep working.
  private verifyPassword(password: string, stored: string): boolean {
    const [scheme, salt, hash] = (stored || "").split("$");
    if (scheme !== "scrypt" || !salt || !hash) return false;
    const test = scryptSync(password, salt, 64);
    const orig = Buffer.from(hash, "hex");
    return test.length === orig.length && timingSafeEqual(test, orig);
  }

  async login(username: string, password: string) {
    const user = await this.users.findOne({ where: { username: (username || "").trim() } });
    if (!user || !this.verifyPassword(password, user.passwordHash)) return null;
    const token = this.jwt.sign({ sub: user.id, username: user.username, role: user.role, orgId: user.orgId });
    return { token, user: await this.me(user.id) };
  }

  async me(userId: string) {
    const user = await this.users.findByPk(userId);
    if (!user) return null;
    const org = user.orgId ? await this.orgs.findByPk(user.orgId) : null;
    return {
      id: user.id,
      username: user.username,
      role: user.role,
      orgId: user.orgId,
      orgName: org?.name ?? null,
      plan: org?.plan === "enterprise" ? "enterprise" : "team",
      slackUserId: user.slackUserId ?? null,
      hasToken: !!user.apiTokenHash,
      leadsTeams: (await this.teams.count({ where: { leadUserId: user.id } })) > 0, // → team-scoped analytics access
    };
  }
}
