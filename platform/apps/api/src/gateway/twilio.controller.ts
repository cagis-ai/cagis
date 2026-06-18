import { Body, Controller, Post, Query, Res } from "@nestjs/common";
import { Response } from "express";
import { DispatcherService } from "../slack/dispatcher.service";

// PUBLIC inbound webhook — Twilio can't send an agent token, so this is NOT behind the
// AgentTokenGuard. It's guarded by a shared URL secret (?s=…) that the admin configures in
// Twilio's console (e.g. .../v1/twilio/inbound?s=YOUR_SECRET). Twilio posts form-encoded
// From / To / Body. (Hardening TODO: validate the X-Twilio-Signature header instead.)
@Controller("v1/twilio")
export class TwilioController {
  constructor(private readonly dispatcher: DispatcherService) {}

  @Post("inbound")
  inbound(@Query("s") s: string, @Body() b: any, @Res() res: Response) {
    const secret = process.env.TWILIO_WEBHOOK_SECRET || "";
    if (!secret || s !== secret) {
      res.status(403).type("text/xml").send("<Response></Response>");
      return;
    }
    this.dispatcher.handleTwilioReply(b?.From || "", b?.Body || "");
    // Empty TwiML — we don't auto-reply (avoids extra message cost); the decision is logged.
    res.type("text/xml").send("<Response></Response>");
  }
}
