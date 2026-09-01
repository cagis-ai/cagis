import { BadRequestException, Controller, ForbiddenException, Get, Post, Query, Req, UseGuards, Body } from "@nestjs/common";
import { JwtGuard } from "../auth/jwt.guard";
import { AgentTokenGuard } from "../common/agent-token.guard";
import { UsageService } from "./usage.service";
import { UsersService } from "../users/users.service";
import { isOrgAdmin, resolveOrg } from "../common/scope";

const KMIN = 3; // k-anonymity: suppress per-developer rows for a team smaller than this

@Controller()
export class UsageController {
  constructor(private readonly usage: UsageService, private readonly users: UsersService) {}

  // Analytics access tiers: org admin → all (or ?teamId= drill-down); team lead → their team(s)
  // only (manager scope); everyone else is rejected here and uses GET /usage/me (self) instead.
  private async scope(req: any, org?: string, teamId?: string): Promise<{ orgId: string; emails: string[] | null; team: boolean }> {
    if (isOrgAdmin(req.user)) {
      const orgId = resolveOrg(req.user, org);
      if (!orgId) throw new BadRequestException("org required");
      if (teamId) return { orgId, emails: await this.users.teamMemberEmails(orgId, [teamId]), team: true };
      return { orgId, emails: null, team: false };
    }
    const orgId = req.user.orgId;
    if (!orgId) throw new ForbiddenException();
    const led = await this.users.teamsLedBy(orgId, req.user.sub);
    const scoped = teamId ? led.filter((t) => t === teamId) : led;
    if (!scoped.length) throw new ForbiddenException(); // not an admin and leads no team → self only
    return { orgId, emails: await this.users.teamMemberEmails(orgId, scoped), team: true };
  }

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

  // Dashboard cost/usage summary (admin=all or ?team= ; team lead=their team).
  @Get("usage/summary")
  @UseGuards(JwtGuard)
  async summary(@Req() req: any, @Query("days") days?: string, @Query("team") teamId?: string, @Query("org") org?: string) {
    const sc = await this.scope(req, org, teamId);
    return this.usage.summary(sc.orgId, Number(days) || 30, sc.emails);
  }

  // Daily spend/token trend (admin=all or ?teamId= ; team lead=their team). ?employee= drills to one.
  @Get("usage/timeseries")
  @UseGuards(JwtGuard)
  async timeseries(@Req() req: any, @Query("days") days?: string, @Query("employee") employee?: string, @Query("team") teamId?: string, @Query("org") org?: string) {
    const sc = await this.scope(req, org, teamId);
    return this.usage.timeseries(sc.orgId, Number(days) || 30, { userEmail: employee || null, emails: sc.emails });
  }

  // Per-developer spend leaderboard. Team-scoped views are k-anonymity-suppressed below KMIN devs.
  @Get("usage/leaderboard")
  @UseGuards(JwtGuard)
  async leaderboard(@Req() req: any, @Query("days") days?: string, @Query("limit") limit?: string, @Query("team") teamId?: string, @Query("org") org?: string) {
    const sc = await this.scope(req, org, teamId);
    const rows = await this.usage.leaderboard(sc.orgId, Number(days) || 30, Number(limit) || 100, sc.emails);
    if (sc.team && rows.filter((r) => r.userEmail).length < KMIN) return []; // too small — don't unmask individuals
    return rows;
  }

  // Leading value indicators (admin all/team, or team lead): acceptance, cost/PR, cost/commit,
  // tokens/session — directional signals from Claude Code analytics, not a performance score.
  @Get("usage/value")
  @UseGuards(JwtGuard)
  async value(@Req() req: any, @Query("days") days?: string, @Query("team") teamId?: string, @Query("org") org?: string) {
    const sc = await this.scope(req, org, teamId);
    return this.usage.valueIndicators(sc.orgId, Number(days) || 30, sc.emails);
  }

  // ROI triangulation (admin all/team, or team lead): ratios + before/after (?adoptionDate=) + cohort.
  @Get("usage/roi")
  @UseGuards(JwtGuard)
  async roi(@Req() req: any, @Query("days") days?: string, @Query("adoptionDate") adoptionDate?: string, @Query("team") teamId?: string, @Query("org") org?: string) {
    const sc = await this.scope(req, org, teamId);
    const adoptionTs = adoptionDate && !isNaN(Date.parse(adoptionDate)) ? Date.parse(adoptionDate) : null;
    return this.usage.roi(sc.orgId, Number(days) || 90, adoptionTs, sc.emails);
  }

  // A developer's OWN usage — transparency self-view, available to every authenticated user.
  @Get("usage/me")
  @UseGuards(JwtGuard)
  async me(@Req() req: any, @Query("days") days?: string) {
    const u = await this.users.findById(req.user.sub);
    return this.usage.selfUsage(req.user.orgId, req.user.sub, u?.email || null, Number(days) || 30);
  }

  // Seat / license right-sizing (admin all/team, or team lead): grade each provisioned agent by how
  // much it's actually used in the window — idle (never), light (a handful of days), active — so
  // underutilized seats surface as concrete cost-reduction candidates. Derived from the roster + usage
  // activity (no seats poller). The $ savings is computed client-side from a per-seat license price.
  @Get("usage/seats")
  @UseGuards(JwtGuard)
  async seats(@Req() req: any, @Query("activeDays") activeDays?: string, @Query("team") teamId?: string, @Query("org") org?: string) {
    const sc = await this.scope(req, org, teamId);
    const days = Math.min(Math.max(Number(activeDays) || 30, 1), 90);
    const roster = await this.users.listByOrg(sc.orgId);
    const teamSet = sc.emails ? new Set(sc.emails) : null; // team scope → only these members
    const provisioned = (roster || [])
      .filter((u: any) => u.hasToken && u.email && (!teamSet || teamSet.has(String(u.email))))
      .map((u: any) => String(u.email));
    const activity = await this.usage.usageByEmail(sc.orgId, days, sc.emails);
    // "Light" = active on very few days: at most ~10% of the window, capped at 7 (min 1). On a 30d
    // window a dev active on ≤3 days is barely using their agent — a right-size/downgrade candidate,
    // distinct from a fully-idle seat (reclaim now). Idle + light together = "not using much".
    const lightMaxDays = Math.min(Math.max(1, Math.round(days * 0.1)), 7);
    const graded = provisioned.map((email) => {
      const a = activity.get(email);
      const activeDays = a?.activeDays || 0;
      const tier = activeDays === 0 ? "idle" : activeDays <= lightMaxDays ? "light" : "active";
      return { email, tier, activeDays, events: a?.events || 0, costUsd: a?.costUsd || 0, lastSeen: a?.lastSeen || null };
    });
    const idle = graded.filter((g) => g.tier === "idle");
    const light = graded.filter((g) => g.tier === "light");
    const active = graded.length - idle.length - light.length;
    // Reclaim/review list: idle first (safe reclaim), then light (review), each ordered by how little
    // they use it. Names are only exposed to admins / team leads (the scope() gate above), matching the
    // existing idleDevelopers treatment.
    const rank = (t: string) => (t === "idle" ? 0 : 1);
    const underutilized = [...idle, ...light]
      .sort((a, b) => rank(a.tier) - rank(b.tier) || a.activeDays - b.activeDays || a.costUsd - b.costUsd)
      .slice(0, 50);
    return {
      assigned: provisioned.length, active, idle: idle.length, light: light.length,
      utilizationPct: provisioned.length ? Math.round((active / provisioned.length) * 100) : 0,
      activeDays: days, lightMaxDays,
      idleDevelopers: idle.map((g) => g.email).slice(0, 20), // kept for back-compat
      underutilized,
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
