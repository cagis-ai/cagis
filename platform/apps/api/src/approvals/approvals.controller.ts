import { BadRequestException, Controller, ForbiddenException, Get, Query, Req, UseGuards } from "@nestjs/common";
import { JwtGuard } from "../auth/jwt.guard";
import { ApprovalsService } from "./approvals.service";
import { resolveOrg } from "../common/scope";

@Controller("approvals")
@UseGuards(JwtGuard)
export class ApprovalsController {
  constructor(private readonly approvals: ApprovalsService) {}

  // Tamper-evidence: verify the org's governance-decision hash chain. Admin-only (org-wide integrity).
  @Get("verify")
  verify(@Req() req: any, @Query("org") org?: string) {
    if (req.user.role === "member") throw new ForbiddenException();
    const orgId = resolveOrg(req.user, org);
    if (!orgId) throw new BadRequestException("org required");
    return this.approvals.verifyChain(orgId);
  }

  @Get()
  async list(
    @Req() req: any,
    @Query("org") org?: string,
    @Query("status") status?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("employee") employee?: string,
    @Query("q") q?: string,
    @Query("page") page?: string,
    @Query("pageSize") pageSize?: string,
  ) {
    // Filter by decision outcome (allow / deny / ask); anything else = the whole list.
    const s = ["allow", "deny", "ask"].includes(status || "") ? status : "all";
    const common = { status: s, from, to, q, page: Number(page) || 1, pageSize: Number(pageSize) || 25 };
    // Members see only their own history (employee filter is ignored for them — never widens scope);
    // admins see the whole org's audit and may narrow it to one employee.
    if (req.user.role === "member") return this.approvals.list({ userId: req.user.sub, ...common });
    const orgId = resolveOrg(req.user, org);
    if (!orgId) throw new BadRequestException("org required");
    return this.approvals.list({ orgId, employee, ...common });
  }
}
