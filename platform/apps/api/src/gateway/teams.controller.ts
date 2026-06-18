import { Body, Controller, Headers, Post, Query, Res } from "@nestjs/common";
import { Response } from "express";
import { DispatcherService } from "../slack/dispatcher.service";
import { verifyInboundJwt } from "../teams/teams-api";

// PUBLIC Bot Framework messaging endpoint — set as the Azure Bot's endpoint (with
// ?s=<TEAMS_WEBHOOK_SECRET>). Two layers: the URL secret as a cheap first gate, and (opt-in via
// TEAMS_VALIDATE_JWT=1) cryptographic validation of the Bot Framework JWT. NOT behind the
// AgentTokenGuard — Teams can't send an agent token.
@Controller("v1/teams")
export class TeamsController {
  constructor(private readonly dispatcher: DispatcherService) {}

  @Post("messages")
  async messages(@Query("s") s: string, @Headers("authorization") auth: string, @Body() b: any, @Res() res: Response) {
    const secret = process.env.TEAMS_WEBHOOK_SECRET || "";
    if (!secret || s !== secret) {
      res.status(403).send();
      return;
    }
    if (process.env.TEAMS_VALIDATE_JWT === "1") {
      const appId = String(b?.recipient?.id || "").replace(/^28:/, "");
      if (!(await verifyInboundJwt(auth || "", appId))) {
        res.status(403).send();
        return;
      }
    }
    await this.dispatcher.handleTeamsActivity(b || {});
    res.status(200).send();
  }
}
