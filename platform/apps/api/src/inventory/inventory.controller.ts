import { BadRequestException, Body, Controller, ForbiddenException, Get, Post, Query, Req, UseGuards } from "@nestjs/common";
import { JwtGuard } from "../auth/jwt.guard";
import { AgentTokenGuard } from "../common/agent-token.guard";
import { InventoryService } from "./inventory.service";
import { isOrgAdmin, resolveOrg } from "../common/scope";

@Controller()
export class InventoryController {
  constructor(private readonly inventory: InventoryService) {}

  // Ingest from the CAGIS plugin (agent token → org + user).
  @Post("v1/inventory")
  @UseGuards(AgentTokenGuard)
  ingest(@Req() req: any, @Body() b: any) {
    if (!req.agent.capabilities?.inventory) return { deviceId: null, assets: 0 };
    return this.inventory.ingest(req.agent.orgId, req.agent.id, b || {});
  }

  // Dashboard reads (org admin, scoped).
  @Get("inventory/devices")
  @UseGuards(JwtGuard)
  devices(@Req() req: any, @Query("org") org?: string) {
    const orgId = this.orgId(req, org);
    return this.inventory.listDevices(orgId);
  }

  @Get("inventory/assets")
  @UseGuards(JwtGuard)
  assets(@Req() req: any, @Query("type") type?: string, @Query("org") org?: string) {
    const orgId = this.orgId(req, org);
    return this.inventory.listAssets(orgId, type);
  }

  private orgId(req: any, requested?: string): string {
    if (!isOrgAdmin(req.user)) throw new ForbiddenException();
    const id = resolveOrg(req.user, requested);
    if (!id) throw new BadRequestException("org required");
    return id;
  }
}
