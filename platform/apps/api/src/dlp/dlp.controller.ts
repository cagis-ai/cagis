import { BadRequestException, Body, Controller, ForbiddenException, Get, Post, Query, Req, UseGuards } from "@nestjs/common";
import { JwtGuard } from "../auth/jwt.guard";
import { DlpService } from "./dlp.service";
import { isOrgAdmin, resolveOrg } from "../common/scope";

@Controller()
@UseGuards(JwtGuard)
export class DlpController {
  constructor(private readonly dlp: DlpService) {}

  @Get("dlp/detectors")
  detectors() {
    return this.dlp.detectorList();
  }

  @Post("dlp/test")
  test(@Body() b: any) {
    return { hits: this.dlp.scan(b?.text || "") };
  }

  @Get("detections")
  list(@Req() req: any, @Query("days") days?: string, @Query("org") org?: string) {
    if (!isOrgAdmin(req.user)) throw new ForbiddenException();
    const orgId = resolveOrg(req.user, org);
    if (!orgId) throw new BadRequestException("org required");
    return this.dlp.list(orgId, Number(days) || 30);
  }
}
