import { BadRequestException, Controller, ForbiddenException, Get, Param, Post, Query, Req, UseGuards, Body } from "@nestjs/common";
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

  // Per-user engagement: classify every provisioned seat idle / light / moderate / heavy by how much
  // they actually use their agent, with token + cost metrics on each row. First-party (usage_events from
  // OTLP + gateway) — works on any plan. Heavy = top quartile of active users by token volume (falls back
  // to event volume when there's no token telemetry). Names are admin/lead-scoped via scope(); a team view
  // below the k-anonymity floor returns tier COUNTS only (no per-person rows).
  @Get("usage/engagement")
  @UseGuards(JwtGuard)
  async engagement(@Req() req: any, @Query("days") days?: string, @Query("team") teamId?: string, @Query("org") org?: string) {
    const sc = await this.scope(req, org, teamId);
    const win = Math.min(Math.max(Number(days) || 30, 1), 90);
    const roster = await this.users.listByOrg(sc.orgId);
    const teamSet = sc.emails ? new Set(sc.emails) : null;
    const provisioned = (roster || []).filter((u: any) => u.hasToken && u.email && (!teamSet || teamSet.has(String(u.email))));
    const activity = await this.usage.usageByEmail(sc.orgId, win, sc.emails);
    const lightMaxDays = Math.min(Math.max(1, Math.round(win * 0.1)), 7); // same "barely used" bound as seats

    const rows = provisioned.map((u: any) => {
      const email = String(u.email);
      const a = activity.get(email);
      const activeDays = a?.activeDays || 0;
      const inputTokens = a?.inputTokens || 0, outputTokens = a?.outputTokens || 0, cacheTokens = a?.cacheTokens || 0;
      const volume = inputTokens + outputTokens;
      const tier = activeDays === 0 ? "idle" : activeDays <= lightMaxDays ? "light" : "active";
      return { user: u.username || email, tier, activeDays, events: a?.events || 0, inputTokens, outputTokens, cacheTokens, costUsd: a?.costUsd || 0, lastActive: a?.lastSeen || null, volume } as any;
    });
    // Split the "active" cohort into heavy (top quartile by token volume) vs moderate. When no token
    // telemetry exists, rank by event volume so the split still means "uses it most".
    const activeRows = rows.filter((r) => r.tier === "active");
    const byEvents = activeRows.every((r) => r.volume === 0);
    activeRows.forEach((r) => (r._v = byEvents ? r.events : r.volume));
    activeRows.sort((a, b) => b._v - a._v);
    const heavyCount = activeRows.length ? Math.max(1, Math.round(activeRows.length * 0.25)) : 0;
    activeRows.forEach((r, i) => (r.tier = i < heavyCount && r._v > 0 ? "heavy" : "moderate"));

    const counts: Record<string, number> = { idle: 0, light: 0, moderate: 0, heavy: 0 };
    let inTok = 0, outTok = 0, cost = 0;
    for (const r of rows) { counts[r.tier] = (counts[r.tier] || 0) + 1; inTok += r.inputTokens; outTok += r.outputTokens; cost += r.costUsd; }
    const rank: Record<string, number> = { heavy: 0, moderate: 1, light: 2, idle: 3 };
    rows.sort((a, b) => rank[a.tier] - rank[b.tier] || b.volume - a.volume || b.events - a.events);
    rows.forEach((r) => { delete r.volume; delete r._v; });

    const base = { window: { days: win, lightMaxDays }, provisioned: provisioned.length, counts, totals: { inputTokens: inTok, outputTokens: outTok, costUsd: Number(cost.toFixed(2)) } };
    // k-anonymity: count users with ACTUAL usage (not provisioned seats) — same basis as /usage/leaderboard.
    // Gating on provisioned seats would be strictly weaker (idle seats pad k), so a team with ≥KMIN seats
    // but <KMIN active people would expose a lone active user's per-person tokens/cost that the leaderboard
    // suppresses on the very same page. Return counts/totals only (aggregate) below the floor, not named rows.
    const withUsage = rows.filter((r) => r.events > 0).length;
    if (sc.team && withUsage < KMIN) return { ...base, users: [], suppressed: true };
    return { ...base, users: rows };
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

  // The TEAM LEAD's window into their team: every member's detail (identity, role, capability overrides,
  // metered usage/cost + last-seen), plus the team's spend-vs-budget and routing posture. Authorized by
  // scope() — an org admin, or the team's own lead (leadUserId === them); anyone else is 403. Read-only:
  // management (capability toggles, token reveal, password reset, budget/routing WRITE) stays admin-only.
  @Get("teams/:id/members")
  @UseGuards(JwtGuard)
  async teamMembers(@Req() req: any, @Param("id") id: string, @Query("org") org?: string, @Query("days") days?: string) {
    const sc = await this.scope(req, org, id); // 403 unless admin or the lead of team `id`; sc.emails = team members
    const d = Math.min(Math.max(Number(days) || 30, 1), 90);
    const [roster, activity, spendRes, team] = await Promise.all([
      this.users.listByOrg(sc.orgId),
      this.usage.usageByEmail(sc.orgId, d, sc.emails),
      this.usage.spend(sc.orgId, null, id),
      this.users.getTeamOverview(sc.orgId, id), // 404 if the team isn't in this org (cross-org guard)
    ]);
    const members = roster
      .filter((u: any) => String(u.teamId) === String(id))
      .map((u: any) => {
        const a = (u.email && activity.get(String(u.email))) || null;
        // "Last seen" must reflect ALL first-party activity, not just LLM-gateway metering. usageByEmail's
        // lastSeen is MAX(usage_events.ts) — 0 for an org with no LLM gateway, so it would always show "—"
        // even when the member is active in agent sessions / skill usage. listByOrg already carries
        // lastSeenAt (the max across agent_sessions + usage_events + asset_usage_events); prefer it, falling
        // back to the gateway ts (lastSeenAt already includes it, so this is just a null-safety belt).
        return {
          id: u.id, username: u.username, email: u.email || null, role: u.role, hasToken: u.hasToken,
          capabilities: u.capabilities,
          costUsd: a ? a.costUsd : 0, events: a ? a.events : 0, activeDays: a ? a.activeDays : 0,
          lastSeen: u.lastSeenAt || (a ? a.lastSeen : null), inputTokens: a ? a.inputTokens : 0, outputTokens: a ? a.outputTokens : 0,
        };
      })
      .sort((x: any, y: any) => y.costUsd - x.costUsd);
    return {
      team: { ...team, spendUsd: Number((spendRes.teamUsd || 0).toFixed(6)) },
      members,
      totals: { members: members.length, costUsd: Number(members.reduce((s: number, m: any) => s + m.costUsd, 0).toFixed(6)) },
      days: d,
    };
  }
}
