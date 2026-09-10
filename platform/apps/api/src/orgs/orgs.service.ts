import { Injectable, NotFoundException } from "@nestjs/common";
import { InjectModel } from "@nestjs/sequelize";
import { Org, User } from "../models";
import { hashPassword, generateId } from "../common/crypto";
import { sanitizeMenuConfig } from "../packages/package-resolve";

@Injectable()
export class OrgsService {
  constructor(
    @InjectModel(Org) private readonly orgs: typeof Org,
    @InjectModel(User) private readonly users: typeof User,
  ) {}

  async list() {
    const orgs = await this.orgs.findAll({ order: [["created_at", "ASC"]] });
    const out = [];
    for (const o of orgs) {
      const userCount = await this.users.count({ where: { orgId: o.id } });
      out.push({ id: o.id, name: o.name, slug: o.slug, createdAt: o.createdAt, userCount, packageId: (o as any).packageId || null });
    }
    return out;
  }

  get(id: string) {
    return this.orgs.findByPk(id);
  }

  async detail(id: string) {
    const o = await this.orgs.findByPk(id);
    if (!o) return null;
    const userCount = await this.users.count({ where: { orgId: id } });
    return { id: o.id, name: o.name, slug: o.slug, createdAt: o.createdAt, defaultEffect: o.defaultEffect, userCount, packageId: (o as any).packageId || null };
  }

  async rename(id: string, name: string) {
    await this.orgs.update({ name: name.trim() }, { where: { id } });
  }

  private slugify(s: string): string {
    return s.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "org";
  }

  async create(name: string, admin: { username: string; password: string; email?: string }) {
    const base = this.slugify(name);
    let slug = base;
    let i = 1;
    while (await this.orgs.findOne({ where: { slug } })) {
      i++;
      slug = `${base}-${i}`;
    }
    const org = await this.orgs.create({
      id: generateId(),
      name: name.trim(),
      slug,
      defaultEffect: "ask",
      createdAt: new Date(),
    } as any);
    await this.users.create({
      id: generateId(),
      username: admin.username.trim(),
      email: admin.email || null,
      passwordHash: hashPassword(admin.password),
      role: "tenant_admin",
      orgId: org.id,
      createdAt: new Date(),
    } as any);
    return org;
  }

  async remove(id: string) {
    await this.orgs.destroy({ where: { id } });
  }

  // ── Per-tenant dashboard menu visibility (super-admin managed) ──
  // Stored SPARSE: only HIDDEN entries ({ key: false }) persist — absent/true = visible. Keys are menu
  // slugs (validated); values coerce to boolean and a truthy (visible) entry is dropped, so the config
  // only ever lists what's turned off. Bounded so a malformed payload can't bloat the row.
  // Per-tenant menu OVERRIDE — tri-state now that a package can set a menu baseline: false hides, true
  // re-shows a package-hidden menu, absent inherits the package. Shared with the package tier sanitizer.
  private sanitizeMenuConfig(input: any): Record<string, boolean> {
    return sanitizeMenuConfig(input);
  }

  async getMenuConfig(id: string): Promise<Record<string, boolean>> {
    const o = await this.orgs.findByPk(id);
    if (!o) throw new NotFoundException("tenant not found");
    return this.sanitizeMenuConfig(o.menuConfig);
  }

  async setMenuConfig(id: string, config: any): Promise<Record<string, boolean>> {
    const o = await this.orgs.findByPk(id);
    if (!o) throw new NotFoundException("tenant not found");
    const clean = this.sanitizeMenuConfig(config);
    await this.orgs.update({ menuConfig: clean }, { where: { id } });
    return clean;
  }
}
