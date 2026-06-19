import { BadRequestException, Body, Controller, Delete, ForbiddenException, Get, Param, Post, Query, Req, UseGuards } from "@nestjs/common";
import { JwtGuard } from "../auth/jwt.guard";
import { ConnectorsService } from "./connectors.service";
import { isOrgAdmin, resolveOrg } from "../common/scope";

// Provider connectors (cost/usage sync). Org-admin only; credentials are write-only (the API
// key is encrypted on create and never returned).
@Controller("connectors")
@UseGuards(JwtGuard)
export class ConnectorsController {
  constructor(private readonly connectors: ConnectorsService) {}

  private orgId(req: any, requested?: string): string {
    if (!isOrgAdmin(req.user)) throw new ForbiddenException();
    const id = resolveOrg(req.user, requested);
    if (!id) throw new BadRequestException("org required");
    return id;
  }

  @Get()
  list(@Req() req: any, @Query("org") org?: string) {
    return this.connectors.list(this.orgId(req, org));
  }

  // Hosted-surface activity (claude.ai/Chat) ingested via the Compliance API. Only enabled
  // employees' events are ever stored, so this view inherently excludes opted-out employees.
  @Get("activity")
  activity(@Req() req: any, @Query() q: any) {
    return this.connectors.listEvents(this.orgId(req, q?.org), {
      page: Number(q?.page) || 1,
      pageSize: Number(q?.pageSize) || 25,
      from: q?.from || undefined,
      to: q?.to || undefined,
      employee: q?.employee || undefined,
      action: q?.action || undefined,
    });
  }

  // Claude Code productivity analytics (daily per-user). Only enabled employees' rows are stored.
  @Get("cc-analytics")
  ccAnalytics(@Req() req: any, @Query() q: any) {
    return this.connectors.listCcAnalytics(this.orgId(req, q?.org), {
      page: Number(q?.page) || 1,
      pageSize: Number(q?.pageSize) || 25,
      from: q?.from || undefined,
      to: q?.to || undefined,
      employee: q?.employee || undefined,
    });
  }

  // Org-wide engagement/adoption (Enterprise Analytics summaries) — aggregate counts.
  @Get("engagement")
  engagement(@Req() req: any, @Query() q: any) {
    return this.connectors.listEngagement(this.orgId(req, q?.org), {
      from: q?.from || undefined, to: q?.to || undefined, limit: Number(q?.limit) || 90,
    });
  }

  // Per-user activity (Enterprise Analytics /users) — enabled employees only.
  @Get("user-activity")
  userActivity(@Req() req: any, @Query() q: any) {
    return this.connectors.listUserActivity(this.orgId(req, q?.org), {
      page: Number(q?.page) || 1, pageSize: Number(q?.pageSize) || 25,
      from: q?.from || undefined, to: q?.to || undefined, employee: q?.employee || undefined,
    });
  }

  // Live-read org governance (Compliance Org Data): effective settings + roles + groups.
  @Get("org-governance")
  orgGovernance(@Req() req: any, @Query("org") org?: string) {
    return this.connectors.orgGovernance(this.orgId(req, org));
  }

  // Live-read org adoption breakdowns (top skills / connectors / chat projects).
  @Get("adoption-breakdowns")
  adoptionBreakdowns(@Req() req: any, @Query("org") org?: string) {
    return this.connectors.adoptionBreakdowns(this.orgId(req, org));
  }

  @Post()
  create(@Req() req: any, @Body() b: any) {
    return this.connectors.create(this.orgId(req, b?.org), b || {});
  }

  @Post(":id/sync")
  sync(@Req() req: any, @Param("id") id: string, @Body() b: any) {
    return this.connectors.sync(this.orgId(req, b?.org), id, b?.full === true);
  }

  @Delete(":id")
  async remove(@Req() req: any, @Param("id") id: string, @Query("org") org?: string) {
    await this.connectors.remove(this.orgId(req, org), id);
    return { ok: true };
  }
}
