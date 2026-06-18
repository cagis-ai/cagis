import { BadRequestException, Body, Controller, ForbiddenException, Get, Put, Post, Query, Req, UseGuards } from "@nestjs/common";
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
  detectors() {
    return this.dlp.detectorList();
  }

  @Post("dlp/test")
  test(@Body() b: any) {
    return { hits: this.dlp.scan(b?.text || "") };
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
  list(@Req() req: any, @Query("days") days?: string, @Query("org") org?: string) {
    if (!isOrgAdmin(req.user)) throw new ForbiddenException();
    const orgId = resolveOrg(req.user, org);
    if (!orgId) throw new BadRequestException("org required");
    return this.dlp.list(orgId, Number(days) || 30);
  }
}
