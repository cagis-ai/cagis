import { BadRequestException, Body, Controller, ForbiddenException, Get, Post, Query, Req, UseGuards } from "@nestjs/common";
import { JwtGuard } from "../auth/jwt.guard";
import { OnboardingService } from "./onboarding.service";
import { isOrgAdmin, resolveOrg } from "../common/scope";

@Controller("onboarding")
@UseGuards(JwtGuard)
export class OnboardingController {
  constructor(private readonly onboarding: OnboardingService) {}

  private orgId(req: any, requested?: string): string {
    if (!isOrgAdmin(req.user)) throw new ForbiddenException();
    const id = resolveOrg(req.user, requested);
    if (!id) throw new BadRequestException("org required");
    return id;
  }

  @Get("slack/users")
  users(@Req() req: any, @Query("org") org?: string) {
    return this.onboarding.slackUsers(this.orgId(req, org));
  }

  @Post("slack/create")
  create(@Req() req: any, @Body() b: any) {
    if (!Array.isArray(b?.picks) || b.picks.length === 0) throw new BadRequestException("picks[] required");
    return this.onboarding.createFromSlack(this.orgId(req, b?.org), b.picks);
  }
}
