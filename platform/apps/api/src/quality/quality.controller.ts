import { BadRequestException, Controller, ForbiddenException, Get, Query, Req, UseGuards } from "@nestjs/common";
import { JwtGuard } from "../auth/jwt.guard";
import { QualityService } from "./quality.service";
import { isOrgAdmin, resolveOrg } from "../common/scope";

@Controller()
@UseGuards(JwtGuard)
export class QualityController {
  constructor(private readonly quality: QualityService) {}

  private orgId(req: any, requested?: string): string {
    if (!isOrgAdmin(req.user)) throw new ForbiddenException();
    const id = resolveOrg(req.user, requested);
    if (!id) throw new BadRequestException("org required: pass ?org=<id> or authenticate as a tenant admin");
    return id;
  }

  // Deterministic, first-party quality overview (org-admin, org-scoped): session health, per-asset
  // reliability, and the agent-output acceptance proxy over the last `days`.
  @Get("quality/overview")
  overview(@Req() req: any, @Query("days") days?: string, @Query("org") org?: string) {
    return this.quality.overview(this.orgId(req, org), Number(days) || 30);
  }
}
