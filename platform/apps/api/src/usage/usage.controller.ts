import { BadRequestException, Controller, ForbiddenException, Get, Post, Query, Req, UseGuards, Body } from "@nestjs/common";
import { JwtGuard } from "../auth/jwt.guard";
import { AgentTokenGuard } from "../common/agent-token.guard";
import { UsageService } from "./usage.service";
import { UsersService } from "../users/users.service";
import { isOrgAdmin, resolveOrg } from "../common/scope";

@Controller()
export class UsageController {
  constructor(private readonly usage: UsageService, private readonly users: UsersService) {}

  // Claude Code OTLP telemetry (agent token in the OTEL headers → org). Never fails the client.
  @Post("v1/otlp/v1/metrics")
  @UseGuards(AgentTokenGuard)
  async metrics(@Req() req: any, @Body() b: any) {
    try {
      await this.usage.ingestOtlp(req.agent.orgId, null, b || {});
    } catch {
      /* telemetry must never break the upstream client */
    }
    return {};
  }

  // Dashboard cost/usage summary (org admin, scoped).
  @Get("usage/summary")
  @UseGuards(JwtGuard)
  summary(@Req() req: any, @Query("days") days?: string, @Query("org") org?: string) {
    if (!isOrgAdmin(req.user)) throw new ForbiddenException();
    const orgId = resolveOrg(req.user, org);
    if (!orgId) throw new BadRequestException("org required");
    return this.usage.summary(orgId, Number(days) || 30);
  }

  // Budget config + this-calendar-month org spend vs limit (org admin). Powers the Budgets page.
  @Get("usage/budget-status")
  @UseGuards(JwtGuard)
  async budgetStatus(@Req() req: any, @Query("org") org?: string) {
    if (!isOrgAdmin(req.user)) throw new ForbiddenException();
    const orgId = resolveOrg(req.user, org);
    if (!orgId) throw new BadRequestException("org required");
    const policy = await this.users.getBudgetPolicy(orgId);
    const { orgUsd } = await this.usage.spend(orgId, null);
    return this.usage.budgetVerdict(policy, orgUsd, 0);
  }
}
