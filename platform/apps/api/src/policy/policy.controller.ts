import { BadRequestException, Body, Controller, Delete, ForbiddenException, Get, Param, Patch, Post, Put, Query, Req, UseGuards } from "@nestjs/common";
import { JwtGuard } from "../auth/jwt.guard";
import { PolicyService } from "./policy.service";
import { isOrgAdmin, resolveOrg } from "../common/scope";

@Controller("policy")
@UseGuards(JwtGuard)
export class PolicyController {
  constructor(private readonly policy: PolicyService) {}

  private orgId(req: any, requested?: string): string {
    if (!isOrgAdmin(req.user)) throw new ForbiddenException();
    const id = resolveOrg(req.user, requested);
    if (!id) throw new BadRequestException("org required");
    return id;
  }

  @Get()
  get(@Req() req: any, @Query("org") org?: string) {
    return this.policy.get(this.orgId(req, org));
  }

  @Post("rules")
  async add(@Req() req: any, @Body() b: any) {
    const id = await this.policy.addRule(this.orgId(req, b?.org), b || {});
    return { id };
  }

  @Patch("rules/:id")
  async patch(@Req() req: any, @Param("id") id: string, @Body() b: any) {
    await this.policy.updateRule(this.orgId(req, b?.org), id, b || {});
    return { ok: true };
  }

  @Delete("rules/:id")
  async del(@Req() req: any, @Param("id") id: string, @Query("org") org?: string) {
    await this.policy.deleteRule(this.orgId(req, org), id);
    return { ok: true };
  }

  @Put("default")
  async setDefault(@Req() req: any, @Body() b: any) {
    const effect = ["allow", "deny", "ask"].includes(b?.defaultEffect) ? b.defaultEffect : "ask";
    await this.policy.setDefault(this.orgId(req, b?.org), effect);
    return { ok: true, defaultEffect: effect };
  }

  @Put("timeout")
  async setTimeout(@Req() req: any, @Body() b: any) {
    // "ask" = defer to the AI tool's own prompt (generic across Claude / Cursor / Codex)
    const onTimeout = ["allow", "deny", "ask"].includes(b?.onTimeout) ? b.onTimeout : "deny";
    await this.policy.setTimeout(this.orgId(req, b?.org), onTimeout);
    return { ok: true, onTimeout };
  }

  // Enforcement mode: "ladder" (ask → Reins dialog/escalation) | "guardrails" (ask → the AI tool's
  // own native prompt; no dialog/channels). deny/allow policy is enforced the same in both.
  @Put("approval-mode")
  async setApprovalMode(@Req() req: any, @Body() b: any) {
    const mode = b?.approvalMode === "guardrails" ? "guardrails" : "ladder";
    return { ok: true, ...(await this.policy.setApprovalMode(this.orgId(req, b?.org), mode)) };
  }

  // Ordered escalation ladder for this org: body.chain = [{channel, windowSec}, …].
  @Put("escalation")
  async setEscalation(@Req() req: any, @Body() b: any) {
    const chain = await this.policy.setEscalationChain(this.orgId(req, b?.org), b?.chain || []);
    return { ok: true, chain };
  }

  // Auto-decision per risk level (low/medium/high). effect not in allow/deny/ask clears it.
  @Put("risk")
  async setRisk(@Req() req: any, @Body() b: any) {
    const risk = ["low", "medium", "high"].includes(b?.risk) ? b.risk : null;
    if (!risk) throw new BadRequestException("risk must be low, medium, or high");
    const effect = ["allow", "deny", "ask"].includes(b?.effect) ? b.effect : null;
    await this.policy.setRiskEffect(this.orgId(req, b?.org), risk, effect);
    return { ok: true, risk, effect: effect || "default" };
  }
}
