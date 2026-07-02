import { Body, Controller, Get, Headers, Param, Post, Query, Res, UseGuards } from "@nestjs/common";
import { Response } from "express";
import { DispatcherService } from "../slack/dispatcher.service";
import { ChannelsService } from "../channels/channels.service";
import { validateSignature } from "../twilio/twilio-api";
import { WebhookThrottleGuard } from "../common/webhook-throttle.guard";

// PUBLIC Twilio webhooks (no agent token). Auth = a PER-ORG URL secret (?s=…) that resolves the
// org's channel, PLUS the X-Twilio-Signature HMAC (using that org's Auth Token) on the
// approval-resolving endpoints. Rate-limited per IP.
@Controller("v1/twilio")
@UseGuards(WebhookThrottleGuard)
export class TwilioController {
  constructor(private readonly dispatcher: DispatcherService, private readonly channels: ChannelsService) {}

  private base() {
    return (process.env.TWILIO_PUBLIC_BASE || "").replace(/\/+$/, "");
  }
  private xml(res: Response, body: string, status = 200) {
    res.status(status).type("text/xml").send(body);
  }

  // Inbound SMS / WhatsApp reply (From / Body, form-encoded).
  @Post("inbound")
  async inbound(@Query("s") s: string, @Body() b: any, @Headers("x-twilio-signature") sig: string, @Res() res: Response) {
    const ch: any = await this.channels.findBySecret(s);
    if (!ch || ch.type !== "twilio") return this.xml(res, "<Response></Response>", 403);
    const authToken = ch.config?.auth_token;
    const url = `${this.base()}/v1/twilio/inbound?s=${s}`;
    // If an Auth Token is configured, a valid signature is REQUIRED (don't skip when the header is
    // absent) — otherwise an attacker who learns the URL secret could forge inbound approvals.
    if (authToken && (!sig || !validateSignature(authToken, url, b || {}, sig))) return this.xml(res, "<Response></Response>", 403);
    this.dispatcher.handleTwilioReply(b?.From || "", b?.Body || "");
    this.xml(res, "<Response></Response>");
  }

  // Voice: TwiML Twilio fetches when the call connects — speak the prompt + gather one digit.
  @Get("voice/:id")
  @Post("voice/:id")
  async voice(@Param("id") id: string, @Query("s") s: string, @Res() res: Response) {
    const ch: any = await this.channels.findBySecret(s);
    if (!ch || ch.type !== "twilio") return this.xml(res, "<Response><Say>Not authorized.</Say></Response>", 403);
    const action = `${this.base()}/v1/twilio/voice/gather/${id}?s=${encodeURIComponent(s)}`;
    this.xml(
      res,
      `<?xml version="1.0" encoding="UTF-8"?><Response><Gather numDigits="1" method="POST" action="${action}"><Say>An A I agent needs your approval. Press 1 to approve, or 2 to deny.</Say></Gather><Say>No input received. Goodbye.</Say></Response>`,
    );
  }

  // Voice: the digit the caller pressed (Digits, form-encoded).
  @Post("voice/gather/:id")
  async gather(@Param("id") id: string, @Query("s") s: string, @Body() b: any, @Headers("x-twilio-signature") sig: string, @Res() res: Response) {
    const ch: any = await this.channels.findBySecret(s);
    if (!ch || ch.type !== "twilio") return this.xml(res, "<Response><Say>Not authorized.</Say></Response>", 403);
    const authToken = ch.config?.auth_token;
    const url = `${this.base()}/v1/twilio/voice/gather/${id}?s=${s}`;
    // Auth Token configured → a valid signature is REQUIRED (see inbound()).
    if (authToken && (!sig || !validateSignature(authToken, url, b || {}, sig))) return this.xml(res, "<Response><Say>Not authorized.</Say></Response>", 403);
    this.dispatcher.handleVoiceGather(id, b?.Digits || "");
    this.xml(res, `<?xml version="1.0" encoding="UTF-8"?><Response><Say>Recorded. Goodbye.</Say></Response>`);
  }
}
