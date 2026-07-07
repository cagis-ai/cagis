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
      await this.usage.ingestOtlp(req.agent.orgId, req.agent.email || req.agent.username || null, b || {}, req.agent.id || null);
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

  // Daily spend/token trend for charts (org admin, scoped). ?employee= filters to one developer.
  @Get("usage/timeseries")
  @UseGuards(JwtGuard)
  timeseries(@Req() req: any, @Query("days") days?: string, @Query("employee") employee?: string, @Query("org") org?: string) {
    if (!isOrgAdmin(req.user)) throw new ForbiddenException();
    const orgId = resolveOrg(req.user, org);
    if (!orgId) throw new BadRequestException("org required");
    return this.usage.timeseries(orgId, Number(days) || 30, { userEmail: employee || null });
  }

  // Per-developer spend leaderboard (org admin, scoped). "Who's heavy / who's light."
  @Get("usage/leaderboard")
  @UseGuards(JwtGuard)
  leaderboard(@Req() req: any, @Query("days") days?: string, @Query("limit") limit?: string, @Query("org") org?: string) {
    if (!isOrgAdmin(req.user)) throw new ForbiddenException();
    const orgId = resolveOrg(req.user, org);
    if (!orgId) throw new BadRequestException("org required");
    return this.usage.leaderboard(orgId, Number(days) || 30, Number(limit) || 100);
  }

  // Leading value/ROI indicators (org admin, scoped): acceptance rate, cost per PR/commit,
  // tokens per session — directional signals from Claude Code analytics, not a performance score.
  @Get("usage/value")
  @UseGuards(JwtGuard)
  value(@Req() req: any, @Query("days") days?: string, @Query("org") org?: string) {
    if (!isOrgAdmin(req.user)) throw new ForbiddenException();
    const orgId = resolveOrg(req.user, org);
    if (!orgId) throw new BadRequestException("org required");
    return this.usage.valueIndicators(orgId, Number(days) || 30);
  }

  // Seat / license utilization (org admin, scoped): provisioned agents vs. those actually active in
  // the window → idle-license count. Derived from the roster + usage activity (no seats poller yet).
  @Get("usage/seats")
  @UseGuards(JwtGuard)
  async seats(@Req() req: any, @Query("activeDays") activeDays?: string, @Query("org") org?: string) {
    if (!isOrgAdmin(req.user)) throw new ForbiddenException();
    const orgId = resolveOrg(req.user, org);
    if (!orgId) throw new BadRequestException("org required");
    const days = Math.min(Math.max(Number(activeDays) || 30, 1), 90);
    const roster = await this.users.listByOrg(orgId);
    const provisioned = (roster || []).filter((u: any) => u.apiTokenHash && u.email).map((u: any) => String(u.email));
    const activeSet = new Set(await this.usage.activeEmails(orgId, days));
    const idleList = provisioned.filter((e) => !activeSet.has(e));
    const active = provisioned.length - idleList.length;
    return {
      assigned: provisioned.length, active, idle: idleList.length,
      utilizationPct: provisioned.length ? Math.round((active / provisioned.length) * 100) : 0,
      activeDays: days, idleDevelopers: idleList.slice(0, 20),
    };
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
