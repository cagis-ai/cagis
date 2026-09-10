import { BadRequestException, Body, Controller, Delete, ForbiddenException, Get, NotFoundException, Param, Patch, Post, Put, Req, UseGuards } from "@nestjs/common";
import { JwtGuard } from "../auth/jwt.guard";
import { OrgsService } from "./orgs.service";

@Controller("orgs")
@UseGuards(JwtGuard)
export class OrgsController {
  constructor(private readonly orgs: OrgsService) {}

  private requireSuper(req: any) {
    if (req.user?.role !== "super_admin") throw new ForbiddenException("Super admin only");
  }

  @Get()
  async list(@Req() req: any) {
    this.requireSuper(req);
    return this.orgs.list();
  }

  @Post()
  async create(@Req() req: any, @Body() body: any) {
    this.requireSuper(req);
    if (!body?.name || !body?.adminUsername || !body?.adminPassword) {
      throw new BadRequestException("name, adminUsername, adminPassword are required");
    }
    const org = await this.orgs.create(body.name, { username: body.adminUsername, password: body.adminPassword, email: body.adminEmail });
    return { id: org.id, name: org.name };
  }

  @Get(":id")
  async detail(@Req() req: any, @Param("id") id: string) {
    this.requireSuper(req);
    const d = await this.orgs.detail(id);
    if (!d) throw new NotFoundException();
    return d;
  }

  @Patch(":id")
  async rename(@Req() req: any, @Param("id") id: string, @Body() body: any) {
    this.requireSuper(req);
    if (!body?.name || !body.name.trim()) throw new BadRequestException("name required");
    await this.orgs.rename(id, body.name);
    return { ok: true };
  }

  @Delete(":id")
  async remove(@Req() req: any, @Param("id") id: string) {
    this.requireSuper(req);
    if (id === req.user.orgId) throw new BadRequestException("You can't delete your own org");
    await this.orgs.remove(id);
    return { ok: true };
  }

  // Per-tenant dashboard menu visibility (super-admin only). The web renders each tenant's rail from
  // this; a hidden ({key:false}) menu is not shown to that tenant's users. Never gates a super_admin.
  @Get(":id/menu-config")
  async getMenu(@Req() req: any, @Param("id") id: string) {
    this.requireSuper(req);
    return { menuConfig: await this.orgs.getMenuConfig(id) };
  }

  @Put(":id/menu-config")
  async setMenu(@Req() req: any, @Param("id") id: string, @Body() body: any) {
    this.requireSuper(req);
    return { menuConfig: await this.orgs.setMenuConfig(id, body?.config) };
  }
}
