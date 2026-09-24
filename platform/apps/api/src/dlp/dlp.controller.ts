import { BadRequestException, Body, Controller, Delete, ForbiddenException, Get, NotFoundException, Param, Put, Post, Query, Req, UseGuards } from "@nestjs/common";
import { JwtGuard } from "../auth/jwt.guard";
import { DlpService, DLP_ACTIONS } from "./dlp.service";
import { isOrgAdmin, resolveOrg } from "../common/scope";

@Controller()
@UseGuards(JwtGuard)
export class DlpController {
  constructor(private readonly dlp: DlpService) {}

  private orgId(req: any, requested?: string): string {
    if (!isOrgAdmin(req.user)) throw new ForbiddenException();
    const id = resolveOrg(req.user, requested);
    if (!id) throw new BadRequestException("org required");
    return id;
  }

  @Get("dlp/detectors")
  async detectors(@Req() req: any, @Query("org") org?: string) {
    return this.dlp.detectorList(this.orgId(req, org));
  }

  // Add a custom detector (admin-defined regex). Body: { name, category, pattern, flags? }.
  @Post("dlp/detectors")
  async addDetector(@Req() req: any, @Body() b: any) {
    return this.dlp.addCustomDetector(this.orgId(req, b?.org), b || {});
  }

  @Delete("dlp/detectors/:id")
  async removeDetector(@Req() req: any, @Param("id") id: string, @Query("org") org?: string) {
    await this.dlp.removeCustomDetector(this.orgId(req, org), id);
    return { ok: true };
  }

  @Post("dlp/test")
  async test(@Req() req: any, @Body() b: any) {
    return { hits: await this.dlp.scan(b?.text || "", this.orgId(req, b?.org)) };
  }

  // Per-detector action policy (org-admin). GET → detectors + effective action + the allowed
  // action set; PUT { detector, action } sets one (action "default" clears the override).
  @Get("dlp/policy")
  async getPolicy(@Req() req: any, @Query("org") org?: string) {
    return { actions: DLP_ACTIONS, detectors: await this.dlp.policyView(this.orgId(req, org)) };
  }

  @Put("dlp/policy")
  async setPolicy(@Req() req: any, @Body() b: any) {
    if (!b?.detector) throw new BadRequestException("detector required");
    const overrides = await this.dlp.setDetectorAction(this.orgId(req, b?.org), String(b.detector), b?.action ?? null);
    return { ok: true, overrides };
  }

  // Email allowlist (org-admin): internal domains / specific addresses whose emails are NOT flagged as
  // PII. GET → the current lists; PUT { domains, addresses } replaces them (validated + normalized).
  @Get("dlp/allowlist")
  async getAllowlist(@Req() req: any, @Query("org") org?: string) {
    return this.dlp.getEmailAllowlist(this.orgId(req, org));
  }

  @Put("dlp/allowlist")
  async setAllowlist(@Req() req: any, @Body() b: any) {
    const allowlist = await this.dlp.setEmailAllowlist(this.orgId(req, b?.org), { domains: b?.domains, addresses: b?.addresses });
    return { ok: true, allowlist };
  }

  @Get("detections")
  list(@Req() req: any, @Query() q: any) {
    if (!isOrgAdmin(req.user)) throw new ForbiddenException();
    const orgId = resolveOrg(req.user, q?.org);
    if (!orgId) throw new BadRequestException("org required");
    return this.dlp.list(orgId, {
      page: Number(q?.page) || 1,
      pageSize: Number(q?.pageSize) || 25,
      from: q?.from || undefined,
      to: q?.to || undefined,
      employee: q?.employee || undefined,
      detector: q?.detector || undefined,
      source: q?.source || undefined,
      action: q?.action || undefined,
      category: q?.category || undefined,
    });
  }

  // Forensic content-review tier (org-admin). List = metadata only; :id decrypts the stored
  // (redacted) body for review. Never returns live secrets — those are tokenized at rest.
  @Get("audit-bodies")
  listBodies(@Req() req: any, @Query() q: any) {
    const orgId = this.orgId(req, q?.org);
    return this.dlp.listBodies(orgId, {
      page: Number(q?.page) || 1,
      pageSize: Number(q?.pageSize) || 25,
      from: q?.from || undefined,
      to: q?.to || undefined,
      employee: q?.employee || undefined,
      surface: q?.surface || undefined,
      session: q?.session || undefined,
    });
  }

  // Conversations grouped by session (turn counts + time range). Declared BEFORE audit-bodies/:id so the
  // literal "sessions" segment isn't swallowed by the :id param route.
  @Get("audit-bodies/sessions")
  listSessions(@Req() req: any, @Query() q: any) {
    const orgId = this.orgId(req, q?.org);
    return this.dlp.listSessions(orgId, {
      page: Number(q?.page) || 1,
      pageSize: Number(q?.pageSize) || 25,
      from: q?.from || undefined,
      to: q?.to || undefined,
      employee: q?.employee || undefined,
    });
  }

  // One conversation as an ordered thread. Default = metadata only; ?bodies=1 decrypts each (redacted) turn
  // inline so the UI can render the whole conversation as a chat in one request.
  @Get("audit-bodies/session/:sessionId")
  getSessionThread(@Req() req: any, @Param("sessionId") sessionId: string, @Query() q: any) {
    return this.dlp.getSessionThread(this.orgId(req, q?.org), sessionId, { withBodies: q?.bodies === "1" || q?.bodies === "true" });
  }

  @Get("audit-bodies/:id")
  async getBody(@Req() req: any, @Param("id") id: string, @Query("org") org?: string) {
    const body = await this.dlp.getBody(this.orgId(req, org), id);
    if (!body) throw new NotFoundException();
    return body;
  }

  // Forensic tier policy (org-admin): mode (flagged|all) + retentionDays. mode=all retains every
  // LLM body (every prompt/response), not just those with a detection.
  @Get("forensics/policy")
  getForensics(@Req() req: any, @Query("org") org?: string) {
    return this.dlp.getForensicsPolicy(this.orgId(req, org));
  }

  @Put("forensics/policy")
  setForensics(@Req() req: any, @Body() b: any) {
    return this.dlp.setForensicsPolicy(this.orgId(req, b?.org), b || {});
  }

  // Cowork transcript-capture policy (org-admin): enable/disable + retentionDays + captureLocal.
  // OFF by default; enabling opts the org into retaining redacted Cowork transcripts. Per-user capture
  // is governed separately by the hosted_visibility toggle on the Team page.
  @Get("cowork/policy")
  getCowork(@Req() req: any, @Query("org") org?: string) {
    return this.dlp.getCoworkPolicy(this.orgId(req, org));
  }

  @Put("cowork/policy")
  setCowork(@Req() req: any, @Body() b: any) {
    return this.dlp.setCoworkPolicy(this.orgId(req, b?.org), b || {});
  }
}
