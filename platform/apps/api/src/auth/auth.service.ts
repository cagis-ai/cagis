import { Injectable } from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";
import { InjectModel } from "@nestjs/sequelize";
import { scryptSync, timingSafeEqual } from "node:crypto";
import { User, Org, Team, Package } from "../models";
import { resolveMenu } from "../packages/package-resolve";
import { effectivePackage } from "../packages/package-lookup";

@Injectable()
export class AuthService {
  constructor(
    @InjectModel(User) private readonly users: typeof User,
    @InjectModel(Org) private readonly orgs: typeof Org,
    @InjectModel(Team) private readonly teams: typeof Team,
    @InjectModel(Package) private readonly packages: typeof Package,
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
    // Teams this user LEADS — powers the persona "My team" nav area + its team switcher (a lead may
    // lead more than one). `leadsTeams` (boolean) is kept for back-compat with existing gates.
    const led = await this.teams.findAll({ where: { leadUserId: user.id }, attributes: ["id", "name"], order: [["name", "ASC"]] });
    // Effective menu visibility = the tenant PACKAGE's baseline, then the per-tenant menuConfig override.
    const pkg = await effectivePackage(this.packages, org);
    const menuConfig = resolveMenu(pkg.menuConfig, org?.menuConfig);
    return {
      id: user.id,
      username: user.username,
      role: user.role,
      orgId: user.orgId,
      orgName: org?.name ?? null,
      plan: org?.plan === "enterprise" ? "enterprise" : "team",
      hasToken: !!user.apiTokenHash,
      leadsTeams: led.length > 0, // → team-scoped analytics access
      leadsTeamIds: led.map((t) => ({ id: t.id, name: t.name })),
      // Effective per-tenant dashboard menu visibility ({ [menuKey]: false } = hidden) — the package tier
      // baseline with the tenant's own menuConfig override applied. The web layout gates each item on it;
      // it never applies to a super_admin (they'd lock themselves out).
      menuConfig,
    };
  }
}
