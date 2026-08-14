import { BadRequestException, Body, Controller, Delete, ForbiddenException, Get, Param, Patch, Post, Put, Query, Req, UseGuards } from "@nestjs/common";
import { JwtGuard } from "../auth/jwt.guard";
import { PolicyService } from "./policy.service";
import { AuditService } from "../audit/audit.service";
import { isOrgAdmin, resolveOrg } from "../common/scope";

@Controller("policy")
@UseGuards(JwtGuard)
export class PolicyController {
  constructor(private readonly policy: PolicyService, private readonly audit: AuditService) {}

  private orgId(req: any, requested?: string): string {
    if (!isOrgAdmin(req.user)) throw new ForbiddenException();
    const id = resolveOrg(req.user, requested);
    if (!id) throw new BadRequestException("org required");
    return id;
  }
  private actor(req: any) { return { id: req.user?.sub, username: req.user?.username }; }

  @Get()
  get(@Req() req: any, @Query("org") org?: string) {
    return this.policy.get(this.orgId(req, org));
  }

  @Post("rules")
  async add(@Req() req: any, @Body() b: any) {
    const orgId = this.orgId(req, b?.org);
    const id = await this.policy.addRule(orgId, b || {});
    await this.audit.record(orgId, this.actor(req), "policy.rule.add", id, { toolPattern: b?.toolPattern, effect: b?.effect, riskEffects: b?.riskEffects });
    return { id };
  }

  @Patch("rules/:id")
  async patch(@Req() req: any, @Param("id") id: string, @Body() b: any) {
    const orgId = this.orgId(req, b?.org);
    await this.policy.updateRule(orgId, id, b || {});
    await this.audit.record(orgId, this.actor(req), "policy.rule.update", id, { fields: Object.keys(b || {}).filter((k) => k !== "org") });
    return { ok: true };
  }

  @Delete("rules/:id")
  async del(@Req() req: any, @Param("id") id: string, @Query("org") org?: string) {
    const orgId = this.orgId(req, org);
    await this.policy.deleteRule(orgId, id);
    await this.audit.record(orgId, this.actor(req), "policy.rule.delete", id);
    return { ok: true };
  }

  @Put("default")
  async setDefault(@Req() req: any, @Body() b: any) {
    const orgId = this.orgId(req, b?.org);
    const effect = ["allow", "deny", "ask"].includes(b?.defaultEffect) ? b.defaultEffect : "ask";
    await this.policy.setDefault(orgId, effect);
    await this.audit.record(orgId, this.actor(req), "policy.default", null, { defaultEffect: effect });
    return { ok: true, defaultEffect: effect };
  }

  @Put("timeout")
  async setTimeout(@Req() req: any, @Body() b: any) {
    const orgId = this.orgId(req, b?.org);
    // "ask" = defer to the AI tool's own prompt (generic across Claude / Cursor / Codex)
    const onTimeout = ["allow", "deny", "ask"].includes(b?.onTimeout) ? b.onTimeout : "deny";
    await this.policy.setTimeout(orgId, onTimeout);
    await this.audit.record(orgId, this.actor(req), "policy.timeout", null, { onTimeout });
    return { ok: true, onTimeout };
  }

  // Enforcement mode: "ladder" (ask → Reins dialog/escalation) | "guardrails" (ask → the AI tool's
  // own native prompt; no dialog/channels). deny/allow policy is enforced the same in both.
  @Put("approval-mode")
  async setApprovalMode(@Req() req: any, @Body() b: any) {
    const orgId = this.orgId(req, b?.org);
    const mode = b?.approvalMode === "guardrails" ? "guardrails" : "ladder";
    const res = await this.policy.setApprovalMode(orgId, mode);
    await this.audit.record(orgId, this.actor(req), "policy.approval-mode", null, { approvalMode: mode });
    return { ok: true, ...res };
  }

  // Ordered escalation ladder for this org: body.chain = [{channel, windowSec}, …].
  @Put("escalation")
  async setEscalation(@Req() req: any, @Body() b: any) {
    const orgId = this.orgId(req, b?.org);
    const chain = await this.policy.setEscalationChain(orgId, b?.chain || []);
    await this.audit.record(orgId, this.actor(req), "policy.escalation", null, { chain });
    return { ok: true, chain };
  }

  // Auto-decision per risk level (low/medium/high). effect not in allow/deny/ask clears it.
  @Put("risk")
  async setRisk(@Req() req: any, @Body() b: any) {
    const orgId = this.orgId(req, b?.org);
    const risk = ["low", "medium", "high"].includes(b?.risk) ? b.risk : null;
    if (!risk) throw new BadRequestException("risk must be low, medium, or high");
    const effect = ["allow", "deny", "ask"].includes(b?.effect) ? b.effect : null;
    await this.policy.setRiskEffect(orgId, risk, effect);
    await this.audit.record(orgId, this.actor(req), "policy.risk", risk, { effect: effect || "default" });
    return { ok: true, risk, effect: effect || "default" };
  }

  // Behavioral-threat enforcement: { mode?: "enforce"|"observe", minSeverity?: "low|medium|high|
  // critical" }. "observe" detects + audits threats but never raises the decision (safe rollout).
  @Put("threat-mode")
  async setThreatMode(@Req() req: any, @Body() b: any) {
    const orgId = this.orgId(req, b?.org);
    const policy = await this.policy.setThreatPolicy(orgId, b);
    await this.audit.record(orgId, this.actor(req), "policy.threat-mode", policy.mode || "enforce", policy);
    return { ok: true, threatPolicy: policy };
  }
}
