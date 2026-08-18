import { BadRequestException, Body, Controller, ForbiddenException, Get, Param, Put, Query, Req, Res, UseGuards } from "@nestjs/common";
import { JwtGuard } from "./jwt.guard";
import { SsoService } from "./sso.service";
import { AuditService } from "../audit/audit.service";
import { isOrgAdmin, resolveOrg } from "../common/scope";

const COOKIE = "cagis_sso";

@Controller()
export class SsoController {
  constructor(private readonly sso: SsoService, private readonly audit: AuditService) {}

  // The API's public base (for the exact, IdP-registered redirect_uri) and the web app's base (final
  // landing). Taken from config, NEVER the request Host header (which is spoofable → open redirect).
  private redirectUri() { return (process.env.SSO_REDIRECT_BASE || "http://127.0.0.1:8091").replace(/\/+$/, "") + "/auth/sso/callback"; }
  private webBase() { return (process.env.SSO_WEB_BASE || "http://localhost:8090").replace(/\/+$/, ""); }

  private setCookie(res: any, val: string, maxAgeSec: number) {
    const parts = [`${COOKIE}=${val}`, "HttpOnly", "SameSite=Lax", "Path=/auth/sso", `Max-Age=${maxAgeSec}`];
    if (process.env.NODE_ENV === "production") parts.push("Secure");
    res.setHeader("Set-Cookie", parts.join("; "));
  }
  private readCookie(req: any): string {
    const raw = String(req.headers?.cookie || "");
    for (const p of raw.split(/;\s*/)) { const i = p.indexOf("="); if (i > 0 && p.slice(0, i) === COOKIE) return decodeURIComponent(p.slice(i + 1)); }
    return "";
  }
  private toLogin(res: any, q: string) { res.redirect(302, `${this.webBase()}/login${q}`); }

  // ---------- admin config (org admin, scoped) ----------
  private orgId(req: any, requested?: string): string {
    if (!isOrgAdmin(req.user)) throw new ForbiddenException();
    const id = resolveOrg(req.user, requested);
    if (!id) throw new BadRequestException("org required");
    return id;
  }
  private actor(req: any) { return { id: req.user?.sub, username: req.user?.username }; }

  @Get("org/sso")
  @UseGuards(JwtGuard)
  getConfig(@Req() req: any, @Query("org") org?: string) {
    return this.sso.getConfig(this.orgId(req, org));
  }

  @Put("org/sso")
  @UseGuards(JwtGuard)
  async setConfig(@Req() req: any, @Body() b: any) {
    const orgId = this.orgId(req, b?.org);
    const res = await this.sso.setConfig(orgId, b || {});
    await this.audit.record(orgId, this.actor(req), "org.sso", null, { enabled: res.enabled, issuer: res.issuer, domains: res.allowedDomains });
    return { ok: true, sso: res };
  }

  // ---------- OIDC flow (public; browser top-level navigation) ----------
  @Get("auth/sso/:slug/start")
  async start(@Param("slug") slug: string, @Res() res: any) {
    try {
      const { location, stateCookie } = await this.sso.start(slug, this.redirectUri());
      this.setCookie(res, encodeURIComponent(stateCookie), 600);
      res.redirect(302, location);
    } catch (e: any) {
      this.toLogin(res, `?sso_error=${encodeURIComponent(e?.message || "sso_failed")}`);
    }
  }

  @Get("auth/sso/callback")
  async callback(@Query("code") code: string, @Query("state") state: string, @Query("error") error: string, @Req() req: any, @Res() res: any) {
    // Clear the transient cookie on every exit (success or failure) — single-use.
    const clear = () => this.setCookie(res, "", 0);
    if (error) { clear(); return this.toLogin(res, `?sso_error=${encodeURIComponent(error)}`); }
    try {
      const { token } = await this.sso.callback(code, state, this.readCookie(req), this.redirectUri());
      clear();
      // Hand the session token to the SPA via the URL fragment (not sent to servers / in referrers).
      res.redirect(302, `${this.webBase()}/login#sso=${encodeURIComponent(token)}`);
    } catch (e: any) {
      clear();
      this.toLogin(res, `?sso_error=${encodeURIComponent(e?.message || "sso_failed")}`);
    }
  }
}
