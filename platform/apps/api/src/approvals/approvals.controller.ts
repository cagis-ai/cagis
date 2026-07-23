import { BadRequestException, Body, Controller, ForbiddenException, Get, NotFoundException, Param, Post, Query, Req, UseGuards } from "@nestjs/common";
import { JwtGuard } from "../auth/jwt.guard";
import { ApprovalsService } from "./approvals.service";
import { resolveOrg } from "../common/scope";

@Controller("approvals")
@UseGuards(JwtGuard)
export class ApprovalsController {
  constructor(private readonly approvals: ApprovalsService) {}

  @Get()
  async list(
    @Req() req: any,
    @Query("org") org?: string,
    @Query("decided") decided?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("employee") employee?: string,
    @Query("q") q?: string,
    @Query("page") page?: string,
    @Query("pageSize") pageSize?: string,
  ) {
    const d = ["all", "auto", "escalated"].includes(decided || "") ? decided : "all";
    const common = { decided: d, from, to, q, page: Number(page) || 1, pageSize: Number(pageSize) || 25 };
    // Members see only their own history (employee filter is ignored for them — never widens scope);
    // admins see the whole org's audit and may narrow it to one employee.
    if (req.user.role === "member") return this.approvals.list({ userId: req.user.sub, ...common });
    const orgId = resolveOrg(req.user, org);
    if (!orgId) throw new BadRequestException("org required");
    return this.approvals.list({ orgId, employee, ...common });
  }

  @Post(":id/decide")
  async decide(@Req() req: any, @Param("id") id: string, @Body() b: any) {
    const ap = await this.approvals.get(id);
    if (!ap) throw new NotFoundException();
    // Only the requesting employee or an admin of that org may decide.
    const isOwner = ap.userId === req.user.sub;
    const isOrgAdminHere =
      req.user.role === "super_admin" || (req.user.role === "tenant_admin" && ap.orgId === req.user.orgId);
    if (!isOwner && !isOrgAdminHere) throw new ForbiddenException();
    const decision = ["allow", "deny"].includes(b?.decision) ? b.decision : null;
    if (!decision) throw new BadRequestException("decision must be allow or deny");
    await this.approvals.resolve(id, decision, req.user.username || "dashboard", b?.reason);
    return { ok: true, decision };
  }
}
