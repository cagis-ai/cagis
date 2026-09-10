import { Body, Controller, Delete, ForbiddenException, Get, Param, Post, Put, Req, UseGuards } from "@nestjs/common";
import { JwtGuard } from "../auth/jwt.guard";
import { PackagesService } from "./packages.service";

// Super-admin-only: manage tenant packages (named tiers) + assign them to tenants. Mirrors the guard style
// of orgs.controller (a plain role check — packages are a PLATFORM resource, not tenant-scoped).
@Controller("packages")
@UseGuards(JwtGuard)
export class PackagesController {
  constructor(private readonly packages: PackagesService) {}

  private requireSuper(req: any) {
    if (req.user?.role !== "super_admin") throw new ForbiddenException("Super admin only");
  }

  @Get()
  async list(@Req() req: any) {
    this.requireSuper(req);
    return this.packages.list();
  }

  // The capability catalog the package editor renders toggles from.
  @Get("catalog")
  catalog(@Req() req: any) {
    this.requireSuper(req);
    return this.packages.catalog();
  }

  @Post()
  async create(@Req() req: any, @Body() body: any) {
    this.requireSuper(req);
    return this.packages.create(body);
  }

  @Put(":id")
  async update(@Req() req: any, @Param("id") id: string, @Body() body: any) {
    this.requireSuper(req);
    return this.packages.update(id, body);
  }

  @Post(":id/default")
  async setDefault(@Req() req: any, @Param("id") id: string) {
    this.requireSuper(req);
    return this.packages.setDefault(id);
  }

  @Delete(":id")
  async remove(@Req() req: any, @Param("id") id: string) {
    this.requireSuper(req);
    return this.packages.remove(id);
  }

  // Assign a package to a tenant (body.packageId null → inherit the default).
  @Put("assign/:orgId")
  async assign(@Req() req: any, @Param("orgId") orgId: string, @Body() body: any) {
    this.requireSuper(req);
    return this.packages.assign(orgId, body?.packageId || null);
  }
}
