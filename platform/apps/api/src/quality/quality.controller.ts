import { BadRequestException, Body, Controller, ForbiddenException, Get, Post, Put, Query, Req, UseGuards } from "@nestjs/common";
import { JwtGuard } from "../auth/jwt.guard";
import { QualityService } from "./quality.service";
import { UsersService } from "../users/users.service";
import { isOrgAdmin, resolveOrg, resolveTeamScope } from "../common/scope";

@Controller()
@UseGuards(JwtGuard)
export class QualityController {
  constructor(private readonly quality: QualityService, private readonly users: UsersService) {}

  private orgId(req: any, requested?: string): string {
    if (!isOrgAdmin(req.user)) throw new ForbiddenException();
    const id = resolveOrg(req.user, requested);
    if (!id) throw new BadRequestException("org required: pass ?org=<id> or authenticate as a tenant admin");
    return id;
  }

  // Deterministic, first-party quality overview (org-admin, org-scoped): session health, per-asset
  // reliability, and the agent-output acceptance proxy over the last `days`.
  @Get("quality/overview")
  overview(@Req() req: any, @Query("days") days?: string, @Query("org") org?: string) {
    return this.quality.overview(this.orgId(req, org), Number(days) || 30);
  }

  // Persisted quality scores (append-only trend). No subjectId → latest score per subject (scoreboard);
  // with subjectId → that subject's history. Org-admin, org-scoped.
  @Get("quality/scores")
  scores(@Req() req: any, @Query("subjectType") subjectType?: string, @Query("subjectId") subjectId?: string, @Query("limit") limit?: string, @Query("org") org?: string) {
    return this.quality.listScores(this.orgId(req, org), { subjectType, subjectId, limit: Number(limit) || undefined });
  }

  // Compute + persist the deterministic (rule) scores for the window — a snapshot for the trend. Manual
  // trigger (no scheduler yet), mirroring connector sync. Org-admin.
  @Post("quality/rescore")
  rescore(@Req() req: any, @Body() b: any) {
    return this.quality.rescore(this.orgId(req, b?.org), Number(b?.days) || 30);
  }

  // Jev/TypeSafe LLM-judge config (org-admin). GET returns the config with the API key REDACTED (hasKey
  // only). PUT sets enable/endpoint/apiKey(write-only)/sampleRate/retentionDays. OFF by default.
  @Get("quality/policy")
  getPolicy(@Req() req: any, @Query("org") org?: string) {
    return this.quality.getQualityPolicy(this.orgId(req, org));
  }

  @Put("quality/policy")
  setPolicy(@Req() req: any, @Body() b: any) {
    return this.quality.setQualityPolicy(this.orgId(req, b?.org), b || {});
  }

  // Run the Jev judge over recent REDACTED sessions and persist a session-quality score each. Opt-in;
  // no-op with {skipped:"disabled"} until configured + enabled. Manual trigger. Org-admin.
  @Post("quality/judge")
  judge(@Req() req: any, @Body() b: any) {
    return this.quality.judgeSessions(this.orgId(req, b?.org), { days: Number(b?.days) || 30, limit: Number(b?.limit) || 50 });
  }

  // GitHub/CodeRabbit PR-review scoring config (org-admin). GET returns the config with the token
  // REDACTED (hasToken only). PUT sets enable/baseUrl/token(write-only)/repos/lookbackDays. OFF by default.
  @Get("quality/github")
  getGithub(@Req() req: any, @Query("org") org?: string) {
    return this.quality.getGithubPolicy(this.orgId(req, org));
  }

  @Put("quality/github")
  setGithub(@Req() req: any, @Body() b: any) {
    return this.quality.setGithubPolicy(this.orgId(req, b?.org), b || {});
  }

  // Pull recent PRs for the configured repos and persist deterministic PR + reviewer (CodeRabbit vs dev)
  // scores. Opt-in; no-op with {skipped:"disabled"} until configured + enabled. Manual trigger. Org-admin.
  @Post("quality/github/sync")
  syncGithub(@Req() req: any, @Body() b: any) {
    return this.quality.syncGithubScores(this.orgId(req, b?.org), { days: Number(b?.days) || undefined });
  }

  // Team-lead leaderboard — quality rolled up by developer or team, worst-first. Manager scope: an org
  // admin sees the whole org (or a `?team=`); a team lead sees the teams they lead; everyone else is 403
  // and uses /quality/coach (self) instead. resolveTeamScope enforces the SAME authz as the other analytics.
  @Get("quality/leaderboard")
  async leaderboard(@Req() req: any, @Query("days") days?: string, @Query("groupBy") groupBy?: string, @Query("team") team?: string, @Query("org") org?: string) {
    const sc = await resolveTeamScope(req.user, this.users, org, team);
    return this.quality.leaderboard(sc.orgId, { days: Number(days) || 30, groupBy: groupBy === "team" ? "team" : "user", emails: sc.emails });
  }

  // Per-person Coach (self-service) — every authenticated user sees their OWN session-quality signals and
  // actionable nudges. Identity is derived from the token (never the request body), so no extra authz.
  @Get("quality/coach")
  coach(@Req() req: any, @Query("days") days?: string) {
    return this.quality.coach(req.user.orgId, req.user.sub, { days: Number(days) || 30 });
  }

  // Run every quality job for the org in one call (deterministic rescore + Jev judge + GitHub sync). The
  // single target an external cron hits to refresh all scores on a schedule — there is no in-process
  // scheduler by design (same as connector syncs). Best-effort; opt-in jobs no-op when disabled. Org-admin.
  @Post("quality/run")
  runAll(@Req() req: any, @Body() b: any) {
    return this.quality.runAll(this.orgId(req, b?.org), { days: Number(b?.days) || 30 });
  }

  // Exec-facing ROI/value summary — real governance + quality counts, a session-health trend vs the prior
  // window, and a DIRECTIONAL hours-saved estimate. Deterministic; org-scoped. Complements usage/roi
  // (cost/productivity) with the risk + quality story. Org-admin.
  @Get("quality/roi")
  roi(@Req() req: any, @Query("days") days?: string, @Query("org") org?: string) {
    return this.quality.roi(this.orgId(req, org), { days: Number(days) || 30 });
  }
}
