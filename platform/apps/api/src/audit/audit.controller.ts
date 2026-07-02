import { BadRequestException, Controller, ForbiddenException, Get, Query, Req, UseGuards } from "@nestjs/common";
import { JwtGuard } from "../auth/jwt.guard";
import { AuditService } from "./audit.service";
import { isOrgAdmin, resolveOrg } from "../common/scope";

// Read-only admin view of the config-change audit trail (org-scoped).
@Controller("audit-log")
@UseGuards(JwtGuard)
export class AuditController {
  constructor(private readonly audit: AuditService) {}

  @Get()
  async list(
    @Req() req: any,
    @Query("org") org?: string,
    @Query("page") page?: string,
    @Query("pageSize") pageSize?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("action") action?: string,
  ) {
    if (!isOrgAdmin(req.user)) throw new ForbiddenException();
    const orgId = resolveOrg(req.user, org);
    if (!orgId) throw new BadRequestException("org required");
    return this.audit.list(orgId, { page: Number(page), pageSize: Number(pageSize), from, to, action });
  }
}
