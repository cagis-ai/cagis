import { Controller, Get, Query, Req, UseGuards } from "@nestjs/common";
import { JwtGuard } from "../auth/jwt.guard";
import { RecommendationsService } from "./recommendations.service";

@Controller()
export class RecommendationsController {
  constructor(private readonly recs: RecommendationsService) {}

  // Personal "Coach" — the logged-in user's own suggestions, derived from the token (never a body).
  // Any authenticated member can read their own; there is no cross-user view here by design (this is an
  // individual improvement surface, not a monitoring one).
  @Get("recommendations")
  @UseGuards(JwtGuard)
  mine(@Req() req: any, @Query("days") days?: string) {
    return this.recs.forUser(req.user.orgId, req.user.sub, Number(days) || 30);
  }
}
