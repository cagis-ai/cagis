import { Injectable } from "@nestjs/common";
import { InjectModel } from "@nestjs/sequelize";
import { Org, User } from "../models";
import { hashPassword, generateId } from "../common/crypto";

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
      out.push({ id: o.id, name: o.name, slug: o.slug, createdAt: o.createdAt, userCount });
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
    return { id: o.id, name: o.name, slug: o.slug, createdAt: o.createdAt, defaultEffect: o.defaultEffect, onTimeout: o.onTimeout, userCount };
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
      onTimeout: "deny",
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
}
