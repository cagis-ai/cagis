import { Controller, Post, Body, BadRequestException } from "@nestjs/common";
import { InjectModel } from "@nestjs/sequelize";
import { DemoRequest } from "./models";
import { randomUUID } from "node:crypto";

// Public, unauthenticated endpoint for the public site's contact form ("Send message" on /contact).
// Persists the submission to Postgres (no CRM). Validated + length-capped + a honeypot to drop obvious bots.
@Controller("v1/contact")
export class ContactController {
  constructor(@InjectModel(DemoRequest) private readonly demo: typeof DemoRequest) {}

  @Post()
  async submit(@Body() b: any) {
    const s = (v: any, max: number) => String(v ?? "").trim().slice(0, max);
    // Honeypot: a hidden field real users never fill. If set, accept silently and drop.
    if (s(b?.website, 100)) return { ok: true };

    const name = s(b?.name, 200);
    const email = s(b?.email, 320);
    if (!name) throw new BadRequestException("Your name is required.");
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new BadRequestException("A valid email address is required.");

    await this.demo.create({
      id: randomUUID(),
      name,
      email,
      company: s(b?.company, 200),
      agents: s(b?.agents, 40),
      message: s(b?.message, 4000),
      source: "marketing-contact",
      createdAt: new Date(),
    } as any);
    return { ok: true };
  }
}
