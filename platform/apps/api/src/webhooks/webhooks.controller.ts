import { BadRequestException, Body, Controller, Delete, ForbiddenException, Get, Param, Post, Put, Query, Req, UseGuards } from "@nestjs/common";
import { JwtGuard } from "../auth/jwt.guard";
import { WebhooksService } from "./webhooks.service";
import { AuditService } from "../audit/audit.service";
import { isOrgAdmin, resolveOrg } from "../common/scope";

// Integrations → outbound event webhooks. Org-admin only; all mutations are audited.
@Controller("integrations/webhooks")
@UseGuards(JwtGuard)
export class WebhooksController {
  constructor(private readonly webhooks: WebhooksService, private readonly audit: AuditService) {}

  private orgId(req: any, requested?: string): string {
    if (!isOrgAdmin(req.user)) throw new ForbiddenException();
    const id = resolveOrg(req.user, requested);
    if (!id) throw new BadRequestException("org required");
    return id;
  }
  private actor(req: any) { return { id: req.user?.sub, username: req.user?.username }; }

  @Get()
  list(@Req() req: any, @Query("org") org?: string) {
    return this.webhooks.list(this.orgId(req, org));
  }

  @Post()
  async create(@Req() req: any, @Body() b: any) {
    const orgId = this.orgId(req, b?.org);
    const res = await this.webhooks.create(orgId, b || {});
    await this.audit.record(orgId, this.actor(req), "webhook.create", res.webhook.id, { url: res.webhook.url, events: res.webhook.events });
    return res;
  }

  @Put(":id")
  async update(@Req() req: any, @Param("id") id: string, @Body() b: any) {
    const orgId = this.orgId(req, b?.org);
    const res = await this.webhooks.update(orgId, id, b || {});
    await this.audit.record(orgId, this.actor(req), "webhook.update", id, { url: res.webhook.url, events: res.webhook.events, enabled: res.webhook.enabled });
    return res;
  }

  @Delete(":id")
  async remove(@Req() req: any, @Param("id") id: string, @Query("org") org?: string) {
    const orgId = this.orgId(req, org);
    const res = await this.webhooks.remove(orgId, id);
    await this.audit.record(orgId, this.actor(req), "webhook.delete", id, null);
    return res;
  }

  @Post(":id/test")
  async test(@Req() req: any, @Param("id") id: string, @Body() b: any) {
    const orgId = this.orgId(req, b?.org);
    return this.webhooks.test(orgId, id);
  }
}
