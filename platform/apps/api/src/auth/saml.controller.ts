import { BadRequestException, Body, Controller, ForbiddenException, Get, Param, Post, Put, Query, Req, Res, UseGuards } from "@nestjs/common";
import { JwtGuard } from "./jwt.guard";
import { SamlService } from "./saml.service";
import { AuditService } from "../audit/audit.service";
import { isOrgAdmin, resolveOrg } from "../common/scope";
import { RateLimiter } from "../common/rate-limit";

@Controller()
export class SamlController {
  constructor(private readonly saml: SamlService, private readonly audit: AuditService) {}

  // Per-IP rate limits on the PUBLIC, unauthenticated SAML routes. The ACS does synchronous XML parse +
  // signature crypto, so this caps the rate of that expensive work an attacker can force. Best-effort IP
  // keying (nginx should forward X-Forwarded-For); if absent the shared bucket still bounds total load.
  private static acsLimiter = new RateLimiter(60, 60_000);   // 60 ACS POSTs / min / IP
  private static loginLimiter = new RateLimiter(60, 60_000); // 60 login starts / min / IP
  private clientIp(req: any): string {
    const xff = String(req.headers?.["x-forwarded-for"] || "").split(",")[0].trim();
    return xff || req.socket?.remoteAddress || req.ip || "unknown";
  }

  private webBase() { return (process.env.SSO_WEB_BASE || "http://localhost:8090").replace(/\/+$/, ""); }
  private toLogin(res: any, q: string) { res.redirect(302, `${this.webBase()}/login${q}`); }

  // ---------- admin config (org admin, scoped) ----------
  private orgId(req: any, requested?: string): string {
    if (!isOrgAdmin(req.user)) throw new ForbiddenException();
    const id = resolveOrg(req.user, requested);
    if (!id) throw new BadRequestException("org required");
    return id;
  }
  private actor(req: any) { return { id: req.user?.sub, username: req.user?.username }; }

  @Get("org/saml")
  @UseGuards(JwtGuard)
  getConfig(@Req() req: any, @Query("org") org?: string) {
    return this.saml.getConfig(this.orgId(req, org));
  }

  @Put("org/saml")
  @UseGuards(JwtGuard)
  async setConfig(@Req() req: any, @Body() b: any) {
    const orgId = this.orgId(req, b?.org);
    const res = await this.saml.setConfig(orgId, b || {});
    await this.audit.record(orgId, this.actor(req), "org.saml", null, { enabled: res.enabled, idpEntityId: res.idpEntityId, domains: res.allowedDomains });
    return { ok: true, saml: res };
  }

  // ---------- SAML flow (public) ----------
  // SP-initiated start: redirect the browser to the IdP with a signed AuthnRequest.
  @Get("auth/saml/:slug/login")
  async login(@Param("slug") slug: string, @Req() req: any, @Res() res: any) {
    if (!SamlController.loginLimiter.allow(this.clientIp(req))) return this.toLogin(res, "?sso_error=rate_limited");
    try {
      const { location } = await this.saml.login(slug);
      res.redirect(302, location);
    } catch (e: any) {
      this.toLogin(res, `?sso_error=${encodeURIComponent(e?.message || "saml_failed")}`);
    }
  }

  // SP metadata for the IdP admin to import (entityID + ACS + NameIDFormat). Global (one SP).
  @Get("auth/saml/metadata")
  async metadata(@Res() res: any) {
    const xml = await this.saml.metadata();
    res.setHeader("Content-Type", "application/xml");
    res.send(xml);
  }

  // Assertion Consumer Service — the IdP POSTs the signed SAMLResponse here (form-encoded, cross-site).
  @Post("auth/saml/acs")
  async acs(@Body() b: any, @Req() req: any, @Res() res: any) {
    if (!SamlController.acsLimiter.allow(this.clientIp(req))) return this.toLogin(res, "?sso_error=rate_limited");
    try {
      const { token } = await this.saml.acs(String(b?.SAMLResponse || ""), String(b?.RelayState || ""));
      // Hand the session token to the SPA via the URL fragment (not sent to servers / in referrers).
      res.redirect(302, `${this.webBase()}/login#sso=${encodeURIComponent(token)}`);
    } catch (e: any) {
      this.toLogin(res, `?sso_error=${encodeURIComponent(e?.message || "saml_failed")}`);
    }
  }
}
