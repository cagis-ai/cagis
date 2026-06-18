import { BadRequestException, Body, Controller, Delete, ForbiddenException, Get, Param, Put, Post, Query, Req, UseGuards } from "@nestjs/common";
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
}
