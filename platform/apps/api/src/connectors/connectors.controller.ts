import { BadRequestException, Body, Controller, Delete, ForbiddenException, Get, Param, Post, Query, Req, UseGuards } from "@nestjs/common";
import { JwtGuard } from "../auth/jwt.guard";
import { ConnectorsService } from "./connectors.service";
import { isOrgAdmin, resolveOrg } from "../common/scope";

// Provider connectors (cost/usage sync). Org-admin only; credentials are write-only (the API
// key is encrypted on create and never returned).
@Controller("connectors")
@UseGuards(JwtGuard)
export class ConnectorsController {
  constructor(private readonly connectors: ConnectorsService) {}

  private orgId(req: any, requested?: string): string {
    if (!isOrgAdmin(req.user)) throw new ForbiddenException();
    const id = resolveOrg(req.user, requested);
    if (!id) throw new BadRequestException("org required");
    return id;
  }

  @Get()
  list(@Req() req: any, @Query("org") org?: string) {
    return this.connectors.list(this.orgId(req, org));
  }

  @Post()
  create(@Req() req: any, @Body() b: any) {
    return this.connectors.create(this.orgId(req, b?.org), b || {});
  }

  @Post(":id/sync")
  sync(@Req() req: any, @Param("id") id: string, @Body() b: any) {
    return this.connectors.sync(this.orgId(req, b?.org), id);
  }

  @Delete(":id")
  async remove(@Req() req: any, @Param("id") id: string, @Query("org") org?: string) {
    await this.connectors.remove(this.orgId(req, org), id);
    return { ok: true };
  }
}
