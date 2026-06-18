import { BadRequestException, Body, Controller, Delete, ForbiddenException, Get, Param, Patch, Post, Query, Req, UseGuards } from "@nestjs/common";
import { JwtGuard } from "../auth/jwt.guard";
import { ChannelsService } from "./channels.service";
import { isOrgAdmin, resolveOrg } from "../common/scope";

@Controller("channels")
@UseGuards(JwtGuard)
export class ChannelsController {
  constructor(private readonly channels: ChannelsService) {}

  private orgId(req: any, requested?: string): string {
    if (!isOrgAdmin(req.user)) throw new ForbiddenException();
    const id = resolveOrg(req.user, requested);
    if (!id) throw new BadRequestException("org required");
    return id;
  }

  @Get()
  list(@Req() req: any, @Query("org") org?: string) {
    return this.channels.listByOrg(this.orgId(req, org));
  }

  // Enabled channel types for the caller's OWN org — any authenticated user (no admin check),
  // so the My Agent page can show only the channels the org actually uses.
  @Get("enabled")
  async enabled(@Req() req: any) {
    return { enabled: await this.channels.enabledTypesForOrg(req.user.orgId) };
  }

  @Post("slack")
  async slack(@Req() req: any, @Body() b: any) {
    const id = await this.channels.upsertSlack(this.orgId(req, b?.org), {
      botToken: b?.botToken,
      appToken: b?.appToken,
      enabled: b?.enabled,
    });
    return { id };
  }

  @Post("telegram")
  async telegram(@Req() req: any, @Body() b: any) {
    const id = await this.channels.upsertTelegram(this.orgId(req, b?.org), { botToken: b?.botToken, enabled: b?.enabled });
    return { id };
  }

  @Post("twilio")
  async twilio(@Req() req: any, @Body() b: any) {
    const id = await this.channels.upsertTwilio(this.orgId(req, b?.org), {
      accountSid: b?.accountSid,
      authToken: b?.authToken,
      smsFrom: b?.smsFrom,
      whatsappFrom: b?.whatsappFrom,
      enabled: b?.enabled,
    });
    return { id };
  }

  @Post("teams")
  async teams(@Req() req: any, @Body() b: any) {
    const id = await this.channels.upsertTeams(this.orgId(req, b?.org), { appId: b?.appId, appPassword: b?.appPassword, enabled: b?.enabled });
    return { id };
  }

  @Patch(":id")
  async patch(@Req() req: any, @Param("id") id: string, @Body() b: any) {
    await this.channels.setEnabled(this.orgId(req, b?.org), id, b?.enabled !== false);
    return { ok: true };
  }

  @Delete(":id")
  async del(@Req() req: any, @Param("id") id: string, @Query("org") org?: string) {
    await this.channels.remove(this.orgId(req, org), id);
    return { ok: true };
  }
}
