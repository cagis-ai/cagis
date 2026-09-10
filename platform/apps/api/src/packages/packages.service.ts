import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import { InjectModel } from "@nestjs/sequelize";
import { Package, Org } from "../models";
import { generateId } from "../common/crypto";
import { CAPABILITIES, sanitizeCapabilities, sanitizeMenuConfig } from "./package-resolve";

// Super-admin management of tenant PACKAGES (named tiers). A package sets a baseline for BOTH functionality
// (capabilities) and UI (menu visibility); one may be the platform default. Per-tenant orgs.capabilities /
// orgs.menuConfig override this baseline (resolved in package-resolve).
@Injectable()
export class PackagesService {
  constructor(
    @InjectModel(Package) private readonly packages: typeof Package,
    @InjectModel(Org) private readonly orgs: typeof Org,
  ) {}

  private cleanName(input: any): string {
    const n = String(input || "").trim().slice(0, 80);
    if (!n) throw new BadRequestException("package name required");
    return n;
  }

  // The capability + menu catalog the package editor renders toggles from (capabilities are the API's
  // source of truth; the web supplies its own menu catalog).
  catalog() {
    return { capabilities: CAPABILITIES };
  }

  // Every package + how many tenants each is assigned to (for the super-admin list).
  async list() {
    const packages = await this.packages.findAll({ order: [["isDefault", "DESC"], ["name", "ASC"]] });
    const orgs = await this.orgs.findAll({ attributes: ["id", "packageId"], raw: true });
    const countBy: Record<string, number> = {};
    for (const o of orgs as any[]) if (o.packageId) countBy[o.packageId] = (countBy[o.packageId] || 0) + 1;
    return packages.map((p: any) => ({ ...p.toJSON(), assignedCount: countBy[p.id] || 0 }));
  }

  async create(input: any) {
    const id = generateId();
    await this.packages.create({
      id,
      name: this.cleanName(input?.name),
      capabilities: sanitizeCapabilities(input?.capabilities),
      menuConfig: sanitizeMenuConfig(input?.menuConfig),
      isDefault: false,
      createdAt: new Date(),
    } as any);
    if (input?.isDefault === true) await this.setDefault(id);
    return this.packages.findByPk(id);
  }

  async update(id: string, input: any) {
    const pkg = await this.packages.findByPk(id);
    if (!pkg) throw new NotFoundException("package not found");
    const patch: any = {};
    if (input?.name !== undefined) patch.name = this.cleanName(input.name);
    if (input?.capabilities !== undefined) patch.capabilities = sanitizeCapabilities(input.capabilities);
    if (input?.menuConfig !== undefined) patch.menuConfig = sanitizeMenuConfig(input.menuConfig);
    if (Object.keys(patch).length) await this.packages.update(patch, { where: { id } });
    if (input?.isDefault === true) await this.setDefault(id);
    return this.packages.findByPk(id);
  }

  // Make `id` the single platform default. Clear any existing default FIRST — the partial unique index
  // (one is_default=true row) would reject two, so the order matters.
  async setDefault(id: string) {
    const pkg = await this.packages.findByPk(id);
    if (!pkg) throw new NotFoundException("package not found");
    await this.packages.update({ isDefault: false } as any, { where: { isDefault: true } });
    await this.packages.update({ isDefault: true } as any, { where: { id } });
    return this.packages.findByPk(id);
  }

  async remove(id: string) {
    // Un-assign any tenants pointing at it first (they fall back to the default / all-on baseline).
    await this.orgs.update({ packageId: null } as any, { where: { packageId: id } });
    await this.packages.destroy({ where: { id } });
    return { ok: true };
  }

  // Assign a package to a tenant (null → inherit the default). Validate the package exists so a bad id
  // can't silently point a tenant at nothing.
  async assign(orgId: string, packageId: string | null) {
    const org = await this.orgs.findByPk(orgId);
    if (!org) throw new NotFoundException("tenant not found");
    if (packageId) {
      const p = await this.packages.findByPk(packageId);
      if (!p) throw new NotFoundException("package not found");
    }
    await this.orgs.update({ packageId: packageId || null } as any, { where: { id: orgId } });
    return { orgId, packageId: packageId || null };
  }
}
