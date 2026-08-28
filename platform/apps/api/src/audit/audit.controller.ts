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

  // Verify the admin/config-change chain (tamper-evidence). Optionally compare against a previously
  // archived checkpoint {sinceSeq, sinceHash} to catch a rewrite made even by a server-secret holder.
  @Get("verify")
  async verify(@Req() req: any, @Query("org") org?: string, @Query("sinceSeq") sinceSeq?: string, @Query("sinceHash") sinceHash?: string) {
    if (!isOrgAdmin(req.user)) throw new ForbiddenException();
    const orgId = resolveOrg(req.user, org);
    if (!orgId) throw new BadRequestException("org required");
    return this.audit.verifyChain(orgId, { sinceSeq: sinceSeq ? Number(sinceSeq) : undefined, sinceHash: sinceHash || undefined });
  }

  // A signed checkpoint of the current audit-chain head, for out-of-band archival by the operator.
  @Get("checkpoint")
  async checkpoint(@Req() req: any, @Query("org") org?: string) {
    if (!isOrgAdmin(req.user)) throw new ForbiddenException();
    const orgId = resolveOrg(req.user, org);
    if (!orgId) throw new BadRequestException("org required");
    return this.audit.checkpoint(orgId);
  }
}
