import { BadRequestException, Controller, Get, Query, Req, UseGuards } from "@nestjs/common";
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
}
