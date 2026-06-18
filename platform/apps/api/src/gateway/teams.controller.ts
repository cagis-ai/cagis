import { Body, Controller, Headers, Post, Query, Res, UseGuards } from "@nestjs/common";
import { Response } from "express";
import { DispatcherService } from "../slack/dispatcher.service";
import { ChannelsService } from "../channels/channels.service";
import { verifyInboundJwt } from "../teams/teams-api";
import { WebhookThrottleGuard } from "../common/webhook-throttle.guard";

// PUBLIC Bot Framework messaging endpoint (no agent token). Auth = a PER-ORG URL secret (?s=…)
// that resolves the org's channel, PLUS (opt-in via TEAMS_VALIDATE_JWT=1) the Bot Framework
// JWT validated against that org's app id. Rate-limited per IP.
@Controller("v1/teams")
@UseGuards(WebhookThrottleGuard)
export class TeamsController {
  constructor(private readonly dispatcher: DispatcherService, private readonly channels: ChannelsService) {}

  @Post("messages")
  async messages(@Query("s") s: string, @Headers("authorization") auth: string, @Body() b: any, @Res() res: Response) {
    const ch: any = await this.channels.findBySecret(s);
    if (!ch || ch.type !== "teams") {
      res.status(403).send();
      return;
    }
    if (process.env.TEAMS_VALIDATE_JWT === "1") {
      if (!(await verifyInboundJwt(auth || "", ch.config?.app_id || ""))) {
        res.status(403).send();
        return;
      }
    }
    await this.dispatcher.handleTeamsActivity(b || {});
    res.status(200).send();
  }
}
