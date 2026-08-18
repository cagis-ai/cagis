import { BadRequestException, Controller, ForbiddenException, Get, Query, Req, UseGuards } from "@nestjs/common";
import { JwtGuard } from "../auth/jwt.guard";
import { ComplianceService } from "./compliance.service";
import { isOrgAdmin, resolveOrg } from "../common/scope";

@Controller("compliance")
@UseGuards(JwtGuard)
export class ComplianceController {
  constructor(private readonly compliance: ComplianceService) {}

  private orgId(req: any, requested?: string): string {
    if (!isOrgAdmin(req.user)) throw new ForbiddenException();
    const id = resolveOrg(req.user, requested);
    if (!id) throw new BadRequestException("org required");
    return id;
  }

  // Framework coverage map + this org's live evidence counts (org admin, scoped).
  @Get("coverage")
  coverage(@Req() req: any, @Query("org") org?: string) {
    return this.compliance.coverage(this.orgId(req, org));
  }
}
