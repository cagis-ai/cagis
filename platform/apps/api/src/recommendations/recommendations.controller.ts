import { Controller, Get, Query, Req, UseGuards } from "@nestjs/common";
import { JwtGuard } from "../auth/jwt.guard";
import { RecommendationsService } from "./recommendations.service";
import { SkillDraftService } from "./skill-draft.service";

@Controller()
export class RecommendationsController {
  constructor(private readonly recs: RecommendationsService, private readonly drafts: SkillDraftService) {}

  // Personal "Coach" — the logged-in user's own suggestions, derived from the token (never a body).
  // Any authenticated member can read their own; there is no cross-user view here by design (this is an
  // individual improvement surface, not a monitoring one).
  @Get("recommendations")
  @UseGuards(JwtGuard)
  mine(@Req() req: any, @Query("days") days?: string) {
    return this.recs.forUser(req.user.orgId, req.user.sub, Number(days) || 30);
  }

  // Recurring-task → skill draft. EXPLICIT + self-scoped: reads only the caller's own recent redacted
  // prompts to draft a candidate skill. This is the one content-reading action, so it's request-initiated,
  // never part of the passive feed.
  @Get("recommendations/skill-draft")
  @UseGuards(JwtGuard)
  skillDraft(@Req() req: any, @Query("days") days?: string) {
    return this.drafts.draftForUser(req.user.orgId, req.user.sub, Number(days) || 30);
  }
}
