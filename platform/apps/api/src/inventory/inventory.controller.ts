import { BadRequestException, Body, Controller, ForbiddenException, Get, Post, Query, Req, UseGuards } from "@nestjs/common";
import { JwtGuard } from "../auth/jwt.guard";
import { AgentTokenGuard } from "../common/agent-token.guard";
import { InventoryService } from "./inventory.service";
import { AssetUsageService } from "./asset-usage.service";
import { UsersService } from "../users/users.service";
import { isOrgAdmin, resolveOrg, resolveTeamScope } from "../common/scope";
import { attributedAgent } from "../common/agent-source";
import { isGatewayService } from "../common/gateway-secret";

@Controller()
export class InventoryController {
  constructor(private readonly inventory: InventoryService, private readonly assetUsage: AssetUsageService, private readonly users: UsersService) {}

  // Ingest from the CAGIS plugin (agent token → org + user).
  @Post("v1/inventory")
  @UseGuards(AgentTokenGuard)
  ingest(@Req() req: any, @Body() b: any) {
    if (!req.agent.capabilities?.inventory) return { deviceId: null, assets: 0 };
    // Pass the authenticated reporter's display identity so security findings raised during ingest
    // (MCP threats, content-integrity drift) are attributed to a person — the hook body carries no
    // userEmail, so without this the threats page shows "—". Username matches the DLP detection convention.
    return this.inventory.ingest(req.agent.orgId, req.agent.id, b || {}, req.agent.username || req.agent.email || null);
  }

  // Skill/plugin/subagent usage beacon from the CAGIS PostToolUse hook (agent token → org + user).
  // Gated by the same `inventory` capability as the asset inventory; best-effort, never blocks the hook.
  // `source` = the reporting agent, normalised to AGENT_IDS (missing → claude-code; "mcp-gateway" only from
  // the attested gateway); the agent token carries no agent identity, so the body is the only place the
  // (attribution-only) label comes from.
  @Post("v1/asset-usage")
  @UseGuards(AgentTokenGuard)
  usageBeacon(@Req() req: any, @Body() b: any) {
    if (!req.agent.capabilities?.inventory) return { ok: false };
    return this.assetUsage.record(req.agent.orgId, req.agent.id || null, req.agent.email || req.agent.username || null, {
      kind: b?.kind, name: b?.name, toolName: b?.toolName, source: attributedAgent(b?.source, isGatewayService(req)), sessionId: b?.sessionId, cwd: b?.cwd,
    });
  }

  // Failed-tool-call beacon from the CAGIS PostToolUse hook — metadata only (tool name + "error", never
  // the error text). Same `inventory` capability gate as the usage beacon; best-effort, never blocks.
  @Post("v1/tool-outcome")
  @UseGuards(AgentTokenGuard)
  toolOutcome(@Req() req: any, @Body() b: any) {
    if (!req.agent.capabilities?.inventory) return { ok: false };
    return this.assetUsage.recordOutcome(req.agent.orgId, req.agent.id || null, {
      toolName: b?.toolName, outcome: b?.outcome, source: attributedAgent(b?.source, isGatewayService(req)), sessionId: b?.sessionId, cwd: b?.cwd,
    });
  }

  // Dashboard reads (org admin, scoped).
  @Get("inventory/devices")
  @UseGuards(JwtGuard)
  devices(@Req() req: any, @Query("org") org?: string) {
    const orgId = this.orgId(req, org);
    return this.inventory.listDevices(orgId);
  }

  @Get("inventory/assets")
  @UseGuards(JwtGuard)
  assets(@Req() req: any, @Query("type") type?: string, @Query("org") org?: string) {
    const orgId = this.orgId(req, org);
    return this.inventory.listAssets(orgId, type);
  }

  // Per-user × per-skill/plugin usage rollups + inventory gap analysis (org admin, scoped). `user` (a
  // userId) narrows the usage rollups to one employee; the org scope is always derived server-side.
  @Get("inventory/usage")
  @UseGuards(JwtGuard)
  usage(@Req() req: any, @Query("days") days?: string, @Query("org") org?: string, @Query("user") user?: string) {
    const orgId = this.orgId(req, org);
    return this.assetUsage.usage(orgId, Number(days) || 30, user || null);
  }

  // Drill-down behind a usage rollup cell (org admin, scoped). Asset mode: `name` (+ optional `kind`,
  // + optional `user` to narrow to one employee) → who ran it. User mode: `userId` → what they run.
  @Get("inventory/usage/detail")
  @UseGuards(JwtGuard)
  usageDetail(
    @Req() req: any,
    @Query("days") days?: string,
    @Query("org") org?: string,
    @Query("name") name?: string,
    @Query("kind") kind?: string,
    @Query("userId") userId?: string,
    @Query("user") user?: string,
  ) {
    const orgId = this.orgId(req, org);
    // `user` (the page's employee filter, for asset mode) and `userId` (user mode) are distinct roles;
    // in asset mode the selector is `user`, in user mode it's `userId`. Thread both through.
    return this.assetUsage.usageDetail(orgId, Number(days) || 30, { name: name || null, kind: kind || null, userId: userId || user || null });
  }

  // Team-lead usage analytics: per-day trend + day×hour activity heatmap + a per-member breakdown (incl.
  // idle/low members) over a window, for a team the caller LEADS (or all their teams). Uses the shared
  // team-scope authz: org admin → any team / whole org; team lead → only teams they lead; else 403.
  // `team` = a teamId, or omit / "all" for the union of the caller's teams.
  @Get("inventory/team-usage")
  @UseGuards(JwtGuard)
  async teamUsage(@Req() req: any, @Query("days") days?: string, @Query("team") team?: string, @Query("org") org?: string) {
    const teamId = team && team !== "all" ? team : null;
    const sc = await resolveTeamScope(req.user, this.users, org, teamId);
    // Admin with no team filter → whole org (emails === null): resolve the org roster's emails for that case.
    const emails = sc.emails ?? (await this.users.listByOrg(sc.orgId)).map((u: any) => u.email).filter(Boolean);
    return this.assetUsage.teamUsage(sc.orgId, Number(days) || 30, emails);
  }

  private orgId(req: any, requested?: string): string {
    if (!isOrgAdmin(req.user)) throw new ForbiddenException();
    const id = resolveOrg(req.user, requested);
    if (!id) throw new BadRequestException("org required");
    return id;
  }
}
