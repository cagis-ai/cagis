import { Body, Controller, Get, Headers, Param, Post, Query, Res } from "@nestjs/common";
import { Response } from "express";
import { DispatcherService } from "../slack/dispatcher.service";

// PUBLIC Twilio webhooks — Twilio can't send an agent token, so these are NOT behind the
// AgentTokenGuard. Two layers of auth: a shared URL secret (?s=…, TWILIO_WEBHOOK_SECRET) as a
// cheap first gate, AND the X-Twilio-Signature HMAC (cryptographic proof from Twilio) on the
// endpoints that resolve approvals (inbound reply + voice gather). Voice callbacks need
// TWILIO_PUBLIC_BASE so the signed URL can be reconstructed exactly.
@Controller("v1/twilio")
export class TwilioController {
  constructor(private readonly dispatcher: DispatcherService) {}

  private ok(s: string) {
    const secret = process.env.TWILIO_WEBHOOK_SECRET || "";
    return !!secret && s === secret;
  }
  private base() {
    return (process.env.TWILIO_PUBLIC_BASE || "").replace(/\/+$/, "");
  }
  private xml(res: Response, body: string, status = 200) {
    res.status(status).type("text/xml").send(body);
  }

  // Inbound SMS / WhatsApp reply (From / Body, form-encoded).
  @Post("inbound")
  async inbound(@Query("s") s: string, @Body() b: any, @Headers("x-twilio-signature") sig: string, @Res() res: Response) {
    if (!this.ok(s)) return this.xml(res, "<Response></Response>", 403);
    const url = `${this.base()}/v1/twilio/inbound?s=${s}`;
    if (!(await this.dispatcher.verifyTwilio(url, b || {}, sig || ""))) return this.xml(res, "<Response></Response>", 403);
    this.dispatcher.handleTwilioReply(b?.From || "", b?.Body || "");
    this.xml(res, "<Response></Response>");
  }

  // Voice: TwiML Twilio fetches when the call connects — speak the prompt + gather one digit.
  @Get("voice/:id")
  @Post("voice/:id")
  voice(@Param("id") id: string, @Query("s") s: string, @Res() res: Response) {
    if (!this.ok(s)) return this.xml(res, "<Response><Say>Not authorized.</Say></Response>", 403);
    const action = `${this.base()}/v1/twilio/voice/gather/${id}?s=${encodeURIComponent(process.env.TWILIO_WEBHOOK_SECRET || "")}`;
    this.xml(
      res,
      `<?xml version="1.0" encoding="UTF-8"?><Response><Gather numDigits="1" method="POST" action="${action}"><Say>An A I agent needs your approval. Press 1 to approve, or 2 to deny.</Say></Gather><Say>No input received. Goodbye.</Say></Response>`,
    );
  }

  // Voice: the digit the caller pressed (Digits, form-encoded).
  @Post("voice/gather/:id")
  async gather(@Param("id") id: string, @Query("s") s: string, @Body() b: any, @Headers("x-twilio-signature") sig: string, @Res() res: Response) {
    if (!this.ok(s)) return this.xml(res, "<Response><Say>Not authorized.</Say></Response>", 403);
    const url = `${this.base()}/v1/twilio/voice/gather/${id}?s=${s}`;
    if (!(await this.dispatcher.verifyTwilio(url, b || {}, sig || ""))) return this.xml(res, "<Response><Say>Not authorized.</Say></Response>", 403);
    this.dispatcher.handleVoiceGather(id, b?.Digits || "");
    this.xml(res, `<?xml version="1.0" encoding="UTF-8"?><Response><Say>Recorded. Goodbye.</Say></Response>`);
  }
}
