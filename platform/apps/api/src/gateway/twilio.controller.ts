import { Body, Controller, Get, Param, Post, Query, Res } from "@nestjs/common";
import { Response } from "express";
import { DispatcherService } from "../slack/dispatcher.service";

// PUBLIC Twilio webhooks — Twilio can't send an agent token, so these are NOT behind the
// AgentTokenGuard. Guarded by a shared URL secret (?s=…) the admin configures in Twilio
// (TWILIO_WEBHOOK_SECRET). Voice callbacks also need TWILIO_PUBLIC_BASE (the public API base
// Twilio fetches). (Hardening TODO: validate the X-Twilio-Signature header.)
@Controller("v1/twilio")
export class TwilioController {
  constructor(private readonly dispatcher: DispatcherService) {}

  private ok(s: string) {
    const secret = process.env.TWILIO_WEBHOOK_SECRET || "";
    return !!secret && s === secret;
  }
  private xml(res: Response, body: string, status = 200) {
    res.status(status).type("text/xml").send(body);
  }

  // Inbound SMS / WhatsApp reply (From / Body, form-encoded).
  @Post("inbound")
  inbound(@Query("s") s: string, @Body() b: any, @Res() res: Response) {
    if (!this.ok(s)) return this.xml(res, "<Response></Response>", 403);
    this.dispatcher.handleTwilioReply(b?.From || "", b?.Body || "");
    // Empty TwiML — no auto-reply (avoids extra cost); the decision is logged.
    this.xml(res, "<Response></Response>");
  }

  // Voice: TwiML Twilio fetches when the call connects — speak the prompt + gather one digit.
  @Get("voice/:id")
  @Post("voice/:id")
  voice(@Param("id") id: string, @Query("s") s: string, @Res() res: Response) {
    if (!this.ok(s)) return this.xml(res, "<Response><Say>Not authorized.</Say></Response>", 403);
    const base = (process.env.TWILIO_PUBLIC_BASE || "").replace(/\/+$/, "");
    const action = `${base}/v1/twilio/voice/gather/${id}?s=${encodeURIComponent(process.env.TWILIO_WEBHOOK_SECRET || "")}`;
    this.xml(
      res,
      `<?xml version="1.0" encoding="UTF-8"?><Response><Gather numDigits="1" method="POST" action="${action}"><Say>An A I agent needs your approval. Press 1 to approve, or 2 to deny.</Say></Gather><Say>No input received. Goodbye.</Say></Response>`,
    );
  }

  // Voice: the digit the caller pressed (Digits, form-encoded).
  @Post("voice/gather/:id")
  gather(@Param("id") id: string, @Query("s") s: string, @Body() b: any, @Res() res: Response) {
    if (!this.ok(s)) return this.xml(res, "<Response><Say>Not authorized.</Say></Response>", 403);
    this.dispatcher.handleVoiceGather(id, b?.Digits || "");
    this.xml(res, `<?xml version="1.0" encoding="UTF-8"?><Response><Say>Recorded. Goodbye.</Say></Response>`);
  }
}
