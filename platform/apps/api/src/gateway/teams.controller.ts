import { Body, Controller, Post, Query, Res } from "@nestjs/common";
import { Response } from "express";
import { DispatcherService } from "../slack/dispatcher.service";

// PUBLIC Bot Framework messaging endpoint — set this as the Azure Bot's messaging endpoint
// (with ?s=<TEAMS_WEBHOOK_SECRET>). Receives Teams activities: Approve/Deny card submits + the
// link message. (Hardening TODO: validate the Bot Framework JWT in Authorization instead of
// the URL secret.) NOT behind the AgentTokenGuard — Teams can't send an agent token.
@Controller("v1/teams")
export class TeamsController {
  constructor(private readonly dispatcher: DispatcherService) {}

  @Post("messages")
  async messages(@Query("s") s: string, @Body() b: any, @Res() res: Response) {
    const secret = process.env.TEAMS_WEBHOOK_SECRET || "";
    if (!secret || s !== secret) {
      res.status(403).send();
      return;
    }
    await this.dispatcher.handleTeamsActivity(b || {});
    res.status(200).send();
  }
}
