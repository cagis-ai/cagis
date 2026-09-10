import { BadRequestException, Controller, ForbiddenException, Get, Query, Req, UseGuards } from "@nestjs/common";
import { JwtGuard } from "../auth/jwt.guard";
import { ApprovalsService } from "./approvals.service";
import { resolveOrg } from "../common/scope";

@Controller("approvals")
@UseGuards(JwtGuard)
export class ApprovalsController {
  constructor(private readonly approvals: ApprovalsService) {}

  // Tamper-evidence: verify the org's governance-decision hash chain. Admin-only (org-wide integrity).
  // Optionally pass a previously-archived out-of-band checkpoint (sinceSeq + sinceHash) to detect a
  // rewrite of history up to that point.
  @Get("verify")
  verify(@Req() req: any, @Query("org") org?: string, @Query("sinceSeq") sinceSeq?: string, @Query("sinceHash") sinceHash?: string) {
    if (req.user.role === "member") throw new ForbiddenException();
    const orgId = resolveOrg(req.user, org);
    if (!orgId) throw new BadRequestException("org required");
    const opts = sinceSeq && sinceHash ? { sinceSeq: Number(sinceSeq), sinceHash: String(sinceHash) } : {};
    return this.approvals.verifyChain(orgId, opts);
  }

  // A signed checkpoint of the current chain head, for out-of-band archival (SIEM / external store).
  // Admin-only. Archive these; feed one back to /verify (sinceSeq + sinceHash) to prove no rewrite.
  @Get("checkpoint")
  checkpoint(@Req() req: any, @Query("org") org?: string) {
    if (req.user.role === "member") throw new ForbiddenException();
    const orgId = resolveOrg(req.user, org);
    if (!orgId) throw new BadRequestException("org required");
    return this.approvals.checkpoint(orgId);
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
    @Query("risk") risk?: string,
    @Query("tool") tool?: string,
    @Query("page") page?: string,
    @Query("pageSize") pageSize?: string,
  ) {
    // Filter by decision outcome (allow / deny / ask); anything else = the whole list.
    const s = ["allow", "deny", "ask"].includes(status || "") ? status : "all";
    const common = { status: s, from, to, q, risk, tool, page: Number(page) || 1, pageSize: Number(pageSize) || 25 };
    // Members see only their own history (employee filter is ignored for them — never widens scope);
    // admins see the whole org's audit and may narrow it to one employee.
    if (req.user.role === "member") return this.approvals.list({ userId: req.user.sub, ...common });
    const orgId = resolveOrg(req.user, org);
    if (!orgId) throw new BadRequestException("org required");
    return this.approvals.list({ orgId, employee, ...common });
  }
}
